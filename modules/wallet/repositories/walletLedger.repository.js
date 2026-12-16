import { WalletLedger } from "../models/WalletLedger.js";
import {
  assertNonEmptyString,
  assertValidObjectId,
  validatePagination,
} from "../domain/money.js";

export const walletLedgerRepository = {
  async createEntry(entryData, session = null) {
    const options = session ? { session } : {};
    const created = await WalletLedger.create([entryData], options);
    return created[0];
  },

  async findByIdempotencyKey(idempotencyKey, session = null) {
    const key = assertNonEmptyString(idempotencyKey, "Idempotency key");
    const query = WalletLedger.findOne({ idempotencyKey: key });
    if (session) query.session(session);
    return await query;
  },

  async findByReferenceId(referenceId, session = null, userId = null) {
    const ref = assertNonEmptyString(referenceId, "Reference ID");
    const filter = { referenceId: ref };
    if (userId) {
      assertValidObjectId(userId, "User ID");
      filter.userId = userId;
    }
    const query = WalletLedger.findOne(filter);
    if (session) query.session(session);
    return await query;
  },

  async findLedgerByUserId(userId, { page = 1, limit = 20 } = {}) {
    assertValidObjectId(userId, "User ID");
    const { page: safePage, limit: safeLimit } = validatePagination({ page, limit });
    const skip = (safePage - 1) * safeLimit;

    const [entries, total] = await Promise.all([
      WalletLedger.find({ userId })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      WalletLedger.countDocuments({ userId }),
    ]);

    return {
      entries,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / safeLimit),
      },
    };
  },
};
