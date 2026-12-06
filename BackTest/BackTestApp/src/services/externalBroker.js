import ExternalBrokerId from "../models/externalBrokerId.js";

export const getAllExternalBrokers = async () => {
  return await ExternalBrokerId.find({}).sort({ external_broker_id: 1 }).lean();
};

export const createExternalBroker = async (data) => {
  const ext = new ExternalBrokerId({
    external_broker_id: data.external_broker_id,
  });
  return await ext.save();
};

export const updateExternalBroker = async (id, data) => {
  const ext = await ExternalBrokerId.findById(id);
  if (!ext) {
    throw new Error("External broker not found");
  }
  ext.external_broker_id = data.external_broker_id;
  return await ext.save();
};

export const deleteExternalBroker = async (id) => {
  const result = await ExternalBrokerId.deleteOne({ _id: id });
  if (result.deletedCount === 0) {
    throw new Error("External broker not found");
  }
  return { message: "External broker deleted successfully" };
};

/** Platforms the order gateway can route LIVE orders to. Added at startup if missing. */
export const SUPPORTED_EXTERNAL_BROKER_IDS = ["upstox", "zerodha", "groww"];

export const ensureSupportedExternalBrokers = async () => {
  for (const external_broker_id of SUPPORTED_EXTERNAL_BROKER_IDS) {
    await ExternalBrokerId.updateOne(
      { external_broker_id },
      { $setOnInsert: { external_broker_id, created_on: new Date(), last_modified_on: new Date() } },
      { upsert: true }
    );
  }
};
