import { recordBrokerOrder, listBrokerOrders } from "../services/brokerOrder.js";

export const recordBrokerOrderController = async (req, res, next) => {
  try {
    const { applied } = await recordBrokerOrder(req.body);
    res.status(applied ? 200 : 202).json({ applied });
  } catch (err) {
    next(err);
  }
};

export const listBrokerOrdersController = async (req, res, next) => {
  try {
    const items = await listBrokerOrders(req.auth.userId, { date: req.query.date, limit: req.query.limit });
    res.status(200).json({ items });
  } catch (err) {
    next(err);
  }
};
