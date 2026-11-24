import { WalletLedger } from "../models/WalletLedger.js";

export const walletLedgerRepository = {
  async createEntry(entryData, session = null) {
    const options = session ? { session } : {};
    const created = await WalletLedger.create([entryData], options);
    return created[0];
  },

  async findByIdempotencyKey(idempotencyKey, session = null) {
    const query = WalletLedger.findOne({ idempotencyKey });
    if (session) query.session(session);
    return await query;
  },

  async findByReferenceId(referenceId, session = null) {
    const query = WalletLedger.findOne({ referenceId });
    if (session) query.session(session);
    return await query;
  },

  async findLedgerByUserId(userId, { page = 1, limit = 20 } = {}) {
    const skip = (page - 1) * limit;
    const [entries, total] = await Promise.all([
      WalletLedger.find({ userId })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      WalletLedger.countDocuments({ userId }),
    ]);

    return {
      entries,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  },
};
