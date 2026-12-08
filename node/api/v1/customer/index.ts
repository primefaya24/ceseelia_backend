// Imports
import {Router} from 'express';
import dotenv from 'dotenv';
dotenv.config();

// User Router
const customerRouter: Router = Router();

// Routes
import route_contact_store from './contact-store/index';
route_contact_store(customerRouter);
import route_quote from './quote/index';
route_quote(customerRouter);
import route_create_order from './create-order/index';
route_create_order(customerRouter);
import route_order_status from './order-status/index';
route_order_status(customerRouter);
import route_review from './review/index';
route_review(customerRouter);
import route_rewards from './rewards/index';
route_rewards(customerRouter);
import route_messages from './messages/index';
route_messages(customerRouter); // L.10

import route_address from './address/index';
route_address(customerRouter); // W.4

// Export Router
export default customerRouter;
