import mongoose from "mongoose";
import { BadRequestError } from "../../../errors/index.js";
import { EXCHANGE_RATES } from "../../../utils/priceInUSD.js";

/**
 * ISO 4217 supported wallet currencies and integer minor-unit scales.
 * USD, INR, EUR, GBP all use 2 fractional decimal places (100 minor units = 1 major unit).
 */
export const DEFAULT_WALLET_CURRENCY = "USD";

export const CURRENCY_CONFIG = Object.freeze({
  USD: { code: "USD", decimals: 2, scale: 100, maxMinorAmount: 100000 * 100 },
  INR: { code: "INR", decimals: 2, scale: 100, maxMinorAmount: 1000000 * 100 },
  EUR: { code: "EUR", decimals: 2, scale: 100, maxMinorAmount: 100000 * 100 },
  GBP: { code: "GBP", decimals: 2, scale: 100, maxMinorAmount: 100000 * 100 },
});

export const SUPPORTED_CURRENCY_CODES = Object.freeze(Object.keys(CURRENCY_CONFIG));

export const WALLET_PURPOSES = Object.freeze([
  "wallet_funding",
  "artist_subscription",
  "subscription_renewal",
  "refund",
  "adjustment",
]);

export const WALLET_ENTRY_TYPES = Object.freeze(["credit", "debit"]);

/**
 * Normalizes and validates a currency code against supported ISO 4217 wallet currencies.
 */
export function normalizeCurrency(currency, { defaultCurrency = null } = {}) {
  if (currency === undefined || currency === null || currency === "") {
    if (defaultCurrency) return normalizeCurrency(defaultCurrency);
    throw new BadRequestError("Currency is required");
  }

  if (typeof currency !== "string") {
    throw new BadRequestError("Currency must be a valid ISO 4217 string code");
  }

  const normalized = currency.trim().toUpperCase();
  if (!CURRENCY_CONFIG[normalized]) {
    throw new BadRequestError(
      `Unsupported currency: ${normalized}. Allowed: ${SUPPORTED_CURRENCY_CODES.join(", ")}`
    );
  }

  return normalized;
}

/**
 * Converts a major-unit monetary value (e.g. 199.50 INR) into exact integer minor units (19950 paise)
 * without using floating-point multiplication/rounding on arbitrary floats.
 */
export function parseMonetaryAmount(
  amount,
  currency = DEFAULT_WALLET_CURRENCY,
  { allowZero = false } = {}
) {
  const code = normalizeCurrency(currency);
  const { decimals, scale, maxMinorAmount } = CURRENCY_CONFIG[code];

  if (typeof amount !== "number" && typeof amount !== "string") {
    throw new BadRequestError("Amount must be a finite positive number");
  }

  if (typeof amount === "number") {
    if (!Number.isFinite(amount)) {
      throw new BadRequestError("Amount must be a finite positive number");
    }
  }

  const str = (typeof amount === "number" ? String(amount) : amount.trim());
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new BadRequestError("Amount must be a positive decimal number without invalid formatting");
  }

  const [wholePart, fracPart = ""] = str.split(".");
  if (fracPart.length > decimals) {
    throw new BadRequestError(
      `Amount cannot exceed ${decimals} decimal places for currency ${code}`
    );
  }

  const paddedFrac = fracPart.padEnd(decimals, "0");
  const wholeNum = Number(wholePart);
  const fracNum = Number(paddedFrac || "0");

  if (!Number.isSafeInteger(wholeNum) || wholeNum > Math.floor(Number.MAX_SAFE_INTEGER / scale)) {
    throw new BadRequestError("Amount exceeds maximum supported safe limit");
  }

  const minorUnits = wholeNum * scale + fracNum;

  if (!Number.isSafeInteger(minorUnits)) {
    throw new BadRequestError("Amount exceeds maximum supported safe limit");
  }

  if (allowZero ? minorUnits < 0 : minorUnits <= 0) {
    throw new BadRequestError(
      allowZero ? "Amount cannot be negative" : "Amount must be greater than zero"
    );
  }

  if (minorUnits > maxMinorAmount) {
    throw new BadRequestError(
      `Amount exceeds maximum single-transaction limit of ${maxMinorAmount / scale} ${code}`
    );
  }

  const majorAmount = minorUnits / scale;
  return {
    currency: code,
    decimals,
    scale,
    minorUnits,
    majorAmount,
  };
}

/**
 * Converts exact integer minor units into canonical major-unit number.
 */
export function minorToMajor(minorUnits, currency = DEFAULT_WALLET_CURRENCY) {
  const code = normalizeCurrency(currency);
  const { decimals, scale } = CURRENCY_CONFIG[code];
  if (!Number.isSafeInteger(minorUnits)) {
    throw new BadRequestError("Minor unit balance must be a safe integer");
  }
  return Number((minorUnits / scale).toFixed(decimals));
}

/**
 * Converts a monetary amount from any supported checkout currency into the target wallet currency
 * using static USD-pivoted exchange rates and exact minor-unit rounding.
 */
export function convertWalletCurrencyAmount({
  amount,
  fromCurrency,
  toCurrency = DEFAULT_WALLET_CURRENCY,
  exchangeRates = EXCHANGE_RATES,
}) {
  const sourceCurrency = normalizeCurrency(fromCurrency);
  const targetCurrency = normalizeCurrency(toCurrency);
  const parsedSource = parseMonetaryAmount(amount, sourceCurrency);

  if (sourceCurrency === targetCurrency) {
    return {
      amount: parsedSource.majorAmount,
      minorUnits: parsedSource.minorUnits,
      currency: targetCurrency,
      originalAmount: parsedSource.majorAmount,
      originalCurrency: sourceCurrency,
      fxRate: 1,
    };
  }

  const fromRate = Number(exchangeRates?.[sourceCurrency]);
  const toRate = Number(exchangeRates?.[targetCurrency]);

  if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(toRate) || toRate <= 0) {
    throw new BadRequestError(
      `Exchange rate unavailable for ${sourceCurrency} to ${targetCurrency}`
    );
  }

  const { scale, maxMinorAmount } = CURRENCY_CONFIG[targetCurrency];
  const convertedMajorExact = (parsedSource.majorAmount * fromRate) / toRate;
  const convertedMinor = Math.round(convertedMajorExact * scale);

  if (!Number.isSafeInteger(convertedMinor) || convertedMinor < 1) {
    throw new BadRequestError(
      `Amount ${parsedSource.majorAmount} ${sourceCurrency} is too small to convert into ${targetCurrency}`
    );
  }

  if (convertedMinor > maxMinorAmount) {
    throw new BadRequestError(
      `Converted amount exceeds maximum single-transaction limit of ${maxMinorAmount / scale} ${targetCurrency}`
    );
  }

  const convertedMajor = minorToMajor(convertedMinor, targetCurrency);
  const effectiveFxRate = Number((fromRate / toRate).toFixed(6));

  return {
    amount: convertedMajor,
    minorUnits: convertedMinor,
    currency: targetCurrency,
    originalAmount: parsedSource.majorAmount,
    originalCurrency: sourceCurrency,
    fxRate: effectiveFxRate,
  };
}

/**
 * Validates MongoDB ObjectId inputs cleanly.
 */
export function assertValidObjectId(id, label = "ID") {
  if (!id || !mongoose.isValidObjectId(id)) {
    throw new BadRequestError(`Valid ${label} is required`);
  }
  return id;
}

/**
 * Validates non-empty string identifiers such as referenceId and idempotencyKey.
 */
export function assertNonEmptyString(value, label, { maxLength = 256 } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError(`${label} is required and must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new BadRequestError(`${label} exceeds maximum length of ${maxLength}`);
  }
  return trimmed;
}

/**
 * Validates wallet ledger purpose enum.
 */
export function assertValidPurpose(purpose) {
  if (typeof purpose !== "string" || !WALLET_PURPOSES.includes(purpose)) {
    throw new BadRequestError(
      `Invalid transaction purpose. Allowed: ${WALLET_PURPOSES.join(", ")}`
    );
  }
  return purpose;
}

/**
 * Strictly validates pagination query parameters.
 */
export function validatePagination({ page = 1, limit = 20 } = {}) {
  const parsePositiveInt = (raw, fieldName) => {
    if (typeof raw === "number") {
      if (!Number.isInteger(raw) || raw < 1) {
        throw new BadRequestError(`${fieldName} must be a positive integer`);
      }
      return raw;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new BadRequestError(`${fieldName} must be a positive integer`);
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new BadRequestError(`${fieldName} must be a positive integer`);
      }
      return parsed;
    }
    throw new BadRequestError(`${fieldName} must be a positive integer`);
  };

  const normalizedPage =
    page === undefined || page === null || page === ""
      ? 1
      : parsePositiveInt(page, "page");

  const normalizedLimit =
    limit === undefined || limit === null || limit === ""
      ? 20
      : parsePositiveInt(limit, "limit");

  if (normalizedLimit > 100) {
    throw new BadRequestError("limit must be between 1 and 100");
  }

  return { page: normalizedPage, limit: normalizedLimit };
}

