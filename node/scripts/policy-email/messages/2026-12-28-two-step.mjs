// Stage AC (owner, 2026-12-28): two-step verification is available; recommends turning it on.
const LINK = "https://app.ceseelia.com/merchant/profile";
const GOOGLE = "https://myaccount.google.com/signinoptions/two-step-verification";

export const subject = "Add a second lock to your Ceseelia account";
export const preheader = "Two-step verification is here. It takes about a minute to turn on.";

export const html = () => `
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25">Add a second lock to your account</h1>
<p style="margin:0 0 14px">Hi there,</p>
<p style="margin:0 0 14px">You can now protect your Ceseelia account with <strong>two-step verification</strong>. When you sign in, you enter your password and then a 6-digit code from an app on your phone. If someone learns your password, they still can't get in without that code.</p>
<p style="margin:0 0 14px">It's optional, but <strong>we recommend turning it on</strong>. Your account holds your store, your orders and your customers' details.</p>
<p style="margin:22px 0 10px"><strong>How to turn it on</strong></p>
<ol style="margin:0 0 14px;padding-left:22px">
<li style="margin-bottom:8px">Install an authenticator app on your phone, if you don't have one. Google Authenticator, Microsoft Authenticator, 1Password and Apple Passwords all work.</li>
<li style="margin-bottom:8px">In Ceseelia, open <strong>Profile</strong> and choose <strong>Set it up</strong> under Two-step verification.</li>
<li>Follow the steps on the screen, then type the code your app shows.</li>
</ol>
<p style="margin:24px 0"><a href="${LINK}" style="display:inline-block;padding:13px 24px;border-radius:999px;background:#6f00ff;color:#ffffff;text-decoration:none;font-weight:600">Open my profile</a></p>
<p style="margin:0 0 14px"><strong>Sign in with Google?</strong> Google handles this step for you. Check that <a href="${GOOGLE}" style="color:#6f00ff">2-Step Verification is on in your Google account</a>.</p>
<p style="margin:0 0 14px"><strong>New or lost phone?</strong> If you still have your old phone, choose <strong>Use a new phone</strong> in Profile. If you've lost it, reply to this email and we'll help you get back in.</p>
<p style="margin:0"><strong>Never give your 6-digit code to anyone</strong>, even someone who says they're from Ceseelia. We'll never ask you for it, or for your password.</p>`;

export const text = () => `Add a second lock to your account

Hi there,

You can now protect your Ceseelia account with two-step verification. When you sign in, you enter your password and then a 6-digit code from an app on your phone. If someone learns your password, they still can't get in without that code.

It's optional, but we recommend turning it on. Your account holds your store, your orders and your customers' details.

How to turn it on
1. Install an authenticator app on your phone, if you don't have one. Google Authenticator, Microsoft Authenticator, 1Password and Apple Passwords all work.
2. In Ceseelia, open Profile and choose "Set it up" under Two-step verification.
3. Follow the steps on the screen, then type the code your app shows.

Open my profile: ${LINK}

Sign in with Google? Google handles this step for you. Check that 2-Step Verification is on in your Google account: ${GOOGLE}

New or lost phone? If you still have your old phone, choose "Use a new phone" in Profile. If you've lost it, reply to this email and we'll help you get back in.

Never give your 6-digit code to anyone, even someone who says they're from Ceseelia. We'll never ask you for it, or for your password.`;
