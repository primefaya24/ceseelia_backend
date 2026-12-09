import { AwsStub } from "aws-sdk-client-mock";
import { BatchGetCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

/* An in-memory DynamoDB table that applies condition and update expressions, for tests about balances. */
type Row = Record<string, any>;
const keyOf = (k: Row) => `${k.pk}|${k.sk}`;
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function fakeTable(ddb: AwsStub<any, any, any>) {
  const rows = new Map<string, Row>();
  const pathOf = (p: string, n: Row) => p.trim().split(".").map((x) => n[x] ?? x);
  const read = (row: Row | undefined, path: string[]) => path.reduce<any>((o, k) => o?.[k], row);
  const condition = (c: string | undefined, row: Row | undefined, n: Row = {}, v: Row = {}): boolean => {
    if (!c) return true;
    const val = (t: string) => (t.startsWith(":") ? v[t] : read(row, pathOf(t, n)));
    const js = c
      .replace(/size\(([^)]*)\) = (:\w+)/g, (_m, p, b) => ` ${val(p)?.length === v[b]} `)
      .replace(/([#\w.]+) IN \(([^)]*)\)/g, (_m, a, list) => ` ${JSON.stringify(list.split(",").map((x: string) => val(x.trim())).includes(val(a)))} `)
      .replace(/attribute_(not_)?exists\(([^)]*)\)/g, (_m, not, p) => ` ${(val(p) === undefined) === !!not} `)
      .replace(/([#:\w.]+) (<>|<=|>=|=|<|>) ([#:\w.]+)/g, (_m, a, op, b) => {
        const [x, y] = [val(a), val(b)];
        if (op === "<>") return String(x !== y);
        if (x === undefined || y === undefined) return "false";
        return String({ "=": JSON.stringify(x) === JSON.stringify(y), "<": x < y, ">": x > y, "<=": x <= y, ">=": x >= y }[op as "="]);
      })
      .replace(/\bAND\b/g, "&&")
      .replace(/\bOR\b/g, "||");
    if (!/^[\s()&|truefals]*$/.test(js)) throw new Error(`fakeTable can't read: ${c} → ${js}`);
    return new Function(`return (${js});`)();
  };
  const update = (input: any): Row => {
    const n = input.ExpressionAttributeNames ?? {};
    const v = input.ExpressionAttributeValues ?? {};
    const before = rows.get(keyOf(input.Key));
    const row: Row = clone(before) ?? { ...input.Key };
    const write = (path: string[], value: unknown) => {
      const parent = path.slice(0, -1).reduce((o, k) => o[k], row);
      parent[path[path.length - 1]] = value;
    };
    const term = (t: string): any => {
      t = t.trim();
      const ifNot = /^if_not_exists\(([^,]+),\s*([^)]+)\)$/.exec(t);
      if (ifNot) return read(before, pathOf(ifNot[1], n)) ?? term(ifNot[2]);
      const append = /^list_append\((.+),\s*(:\w+)\)$/.exec(t);
      if (append) return [...term(append[1]), ...term(append[2])];
      const math = /^(\S+) ([+-]) (\S+)$/.exec(t);
      if (math) return math[2] === "+" ? term(math[1]) + term(math[3]) : term(math[1]) - term(math[3]);
      return t.startsWith(":") ? v[t] : read(before, pathOf(t, n));
    };
    for (const part of input.UpdateExpression.split(/(?=\b(?:SET|ADD|REMOVE)\b )/)) {
      const [, verb, body] = /^(\w+) ([\s\S]*)$/.exec(part.trim())!;
      for (const one of body.split(/,(?![^(]*\))/)) {
        if (verb === "SET") write(pathOf(one.slice(0, one.indexOf("=")), n), clone(term(one.slice(one.indexOf("=") + 1))));
        else if (verb === "ADD") {
          const [name, by] = one.trim().split(/\s+/);
          write(pathOf(name, n), (read(before, pathOf(name, n)) ?? 0) + v[by]);
        } else delete row[pathOf(one, n)[0]];
      }
    }
    return row;
  };
  const ok = (i: any) => condition(i.ConditionExpression, rows.get(keyOf(i.Key ?? i.Item)), i.ExpressionAttributeNames, i.ExpressionAttributeValues);
  const apply = (kind: string, i: any) => {
    if (kind === "Put") rows.set(keyOf(i.Item), clone(i.Item));
    else if (kind === "Delete") rows.delete(keyOf(i.Key));
    else if (kind === "Update") rows.set(keyOf(i.Key), update(i));
  };
  const single = (kind: string) => (i: any) => {
    if (!ok(i)) throw Object.assign(new Error("cond"), { name: "ConditionalCheckFailedException" });
    apply(kind, i);
    return kind === "Update" ? { Attributes: clone(rows.get(keyOf(i.Key))) } : {};
  };
  return {
    rows,
    put: (row: Row) => void rows.set(keyOf(row), clone(row)),
    start() {
      rows.clear();
      ddb.reset();
      ddb.on(GetCommand).callsFake((i) => ({ Item: clone(rows.get(keyOf(i.Key))) }));
      ddb.on(PutCommand).callsFake(single("Put"));
      ddb.on(UpdateCommand).callsFake(single("Update"));
      ddb.on(DeleteCommand).callsFake(single("Delete"));
      ddb.on(BatchGetCommand).callsFake((i) => {
        const [table, q] = Object.entries<any>(i.RequestItems)[0];
        return { Responses: { [table]: q.Keys.map((k: Row) => clone(rows.get(keyOf(k)))).filter(Boolean) } };
      });
      ddb.on(QueryCommand).callsFake((i) => {
        const v = i.ExpressionAttributeValues;
        const prefix = v[":prefix"] ?? v[":sk_prefix"] ?? v[":order"] ?? v[":p"];
        const Items = [...rows.values()]
          .filter((r) => r.pk === (v[":pk"] ?? i.ExpressionAttributeValues[":pk"]))
          .filter((r) => (prefix ? r.sk.startsWith(prefix) : true) && (v[":before"] ? r.sk < v[":before"] : true))
          .sort((a, b) => (a.sk < b.sk ? -1 : 1));
        return { Items: clone(Items) };
      });
      ddb.on(TransactWriteCommand).callsFake((i) => {
        const items = i.TransactItems.map((t: Row) => Object.entries<any>(t)[0]);
        const keys = items.map(([, x]: any) => keyOf(x.Key ?? x.Item));
        if (new Set(keys).size !== keys.length) throw new Error("A transaction can't touch a row twice");
        const reasons = items.map(([, x]: any) => ({ Code: ok(x) ? "None" : "ConditionalCheckFailed" }));
        if (reasons.some((r: Row) => r.Code !== "None")) throw Object.assign(new Error("tx"), { name: "TransactionCanceledException", CancellationReasons: reasons });
        items.forEach(([kind, x]: any) => apply(kind, x));
        return {};
      });
    },
  };
}
