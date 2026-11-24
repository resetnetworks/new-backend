import { Wallet } from "../models/Wallet.js";

export const walletRepository = {
  async findByUserId(userId, session = null) {
    const query = Wallet.findOne({ userId });
    if (session) query.session(session);
    return await query;
  },

  async findById(walletId, session = null) {
    const query = Wallet.findById(walletId);
    if (session) query.session(session);
    return await query;
  },

  async getOrCreateWallet(userId, currency = "INR", session = null) {
    let wallet = await this.findByUserId(userId, session);
    if (!wallet) {
      const options = session ? { session } : {};
      const created = await Wallet.create(
        [
          {
            userId,
            currency: currency.toUpperCase(),
            balance: 0,
            status: "active",
          },
        ],
        options
      );
      wallet = created[0];
    }
    return wallet;
  },

  /**
   * Atomic decrement with overdraft protection.
   * Returns updated document, or null if insufficient balance or inactive wallet.
   */
  async atomicDebit(walletId, amount, session = null) {
    const options = { new: true, runValidators: true };
    if (session) options.session = session;

    return await Wallet.findOneAndUpdate(
      {
        _id: walletId,
        balance: { $gte: amount },
        status: "active",
      },
      {
        $inc: {
          balance: -amount,
          version: 1,
        },
      },
      options
    );
  },

  /**
   * Atomic increment for wallet credits.
   * Returns updated document, or null if wallet not found or inactive.
   */
  async atomicCredit(walletId, amount, session = null) {
    const options = { new: true, runValidators: true };
    if (session) options.session = session;

    return await Wallet.findOneAndUpdate(
      {
        _id: walletId,
        status: "active",
      },
      {
        $inc: {
          balance: amount,
          version: 1,
        },
      },
      options
    );
  },
};
