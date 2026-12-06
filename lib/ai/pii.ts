const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const E164 = /\+[1-9](?:[\s.-]?\d){7,14}\b/g;
const SG_LOCAL = /(?<!\d)[3689]\d{3}[\s.-]?\d{4}(?!\d)/g;
const MY_MOBILE = /(?<!\d)01\d(?:[\s.-]?\d){7,8}(?!\d)/g;
const MY_LAND = /(?<!\d)0[3-9](?:[\s.-]?\d){7,8}(?!\d)/g;
const ID_MOBILE = /(?<!\d)08(?:[\s.-]?\d){8,11}(?!\d)/g;
const PH_MM_MOBILE = /(?<!\d)09(?:[\s.-]?\d){8,10}(?!\d)/g;
const IN_MOBILE = /(?<!\d)0?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const LK_LOCAL = /(?<!\d)0[1-9]\d(?:[\s.-]?\d){7}(?!\d)/g;
const NRIC = /\b[STFGM]\d{7}[A-Z]\b/gi;
const MY_NRIC = /\b\d{6}-\d{2}-\d{4}\b/g;
const AADHAAR = /\b\d{4}[\s-]\d{4}[\s-]\d{4}\b/g;
const TWELVE_DIGIT = /\b\d{12}\b/g;
const LK_NIC = /\b\d{9}[VXvx]\b/g;
const PASSPORT = /\b[A-Z]{1,2}\d{7,9}\b/g;

const PHONES = [E164, SG_LOCAL, MY_MOBILE, MY_LAND, ID_MOBILE, PH_MM_MOBILE, IN_MOBILE, LK_LOCAL];

/** On unless AI_PII_MINIMISATION is exactly "false". */
export function piiMinimisationEnabled(): boolean {
  return process.env.AI_PII_MINIMISATION !== "false";
}

/**
 * Strips emails, E.164 numbers, and local phone formats for SG, MY, ID, PH, MM, IN, and LK,
 * plus NRIC/FIN, Malaysian NRIC, Aadhaar, Sri Lankan NIC, and passport-like tokens.
 * Licence numbers such as 00C0000 and dates are left alone.
 */
export function minimisePii(input: string): string {
  if (!piiMinimisationEnabled() || !input) return input;
  let text = input.replace(EMAIL, "[redacted]");
  for (const pattern of PHONES) text = text.replace(pattern, "[redacted]");
  return text
    .replace(NRIC, "[redacted]")
    .replace(MY_NRIC, "[redacted]")
    .replace(AADHAAR, "[redacted]")
    .replace(TWELVE_DIGIT, "[redacted]")
    .replace(LK_NIC, "[redacted]")
    .replace(PASSPORT, "[redacted]");
}
