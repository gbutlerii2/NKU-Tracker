// Website forms -> the Tracker's Donors list.
//
// Turned on and off in the Website inbox (inbox.html, admins only); the setting
// lives in Firestore private/webforms:
//   { addDonors: boolean, kinds: string[] }   kinds = which forms add donors
// When it is on, a submission of one of those forms also becomes a donor:
//   - someone already in Donors with the same email is NOT duplicated; their
//     blank phone / address are filled in and the submission is added to Notes;
//   - anyone else becomes a new donor (status New, tag "Website"), with the
//     amount they mentioned as the potential gift.
// The inbox entry is kept either way, so the team still reviews it.
import type { Firestore } from "firebase-admin/firestore";
import { FORMS } from "./forms.mts";

export type WebformSettings = { addDonors: boolean; kinds: string[] };

// The forms that are about giving. The others (contact, volunteer, updates
// list, donation question) can be ticked in the inbox too.
export const DEFAULT_DONOR_KINDS = ["gift", "zeffy", "pledge", "inkind"];

const SETTINGS_DOC = ["private", "webforms"] as const;

export async function getWebformSettings(db: Firestore): Promise<WebformSettings> {
  const x = (await db.collection(SETTINGS_DOC[0]).doc(SETTINGS_DOC[1]).get()).data() || {};
  const kinds = Array.isArray(x.kinds) ? x.kinds.filter((k: unknown) => typeof k === "string" && FORMS[k as string]) : DEFAULT_DONOR_KINDS;
  return { addDonors: x.addDonors === true, kinds };
}

export async function saveWebformSettings(db: Firestore, input: Partial<WebformSettings>, by: string): Promise<WebformSettings> {
  const before = await getWebformSettings(db);
  const next: WebformSettings = {
    addDonors: typeof input.addDonors === "boolean" ? input.addDonors : before.addDonors,
    kinds: Array.isArray(input.kinds) ? input.kinds.filter((k) => typeof k === "string" && !!FORMS[k]) : before.kinds,
  };
  await db.collection(SETTINGS_DOC[0]).doc(SETTINGS_DOC[1]).set({ ...next, updatedBy: by, updatedAt: new Date().toISOString() });
  return next;
}

// Same labels as the inbox page, for the note written on the donor.
const LABELS: Record<string, string> = {
  name: "Name", email: "Email", phone: "Phone", address: "Mailing address", company: "Company or donor", topic: "Topic", message: "Message",
  method: "How they're giving", amount: "Amount", expectedDate: "Expected date", shares: "Shares", fundCompany: "Fund or IRA company",
  recognitionName: "Recognition name", inHonorOf: "In honor or memory of", anonymous: "Keep anonymous", whyIGave: "Why I gave",
  frequency: "How often", via: "Zeffy payment", installments: "Installments", begin_monthly: "Monthly from", begin_quarterly: "Quarterly from",
  begin_semiannually: "Semi-annually from", begin_annually: "Annually from", payment: "Plans to pay by", license: "License / registration",
  proposedDates: "Proposed dates", offer: "Offer", estimatedValue: "Estimated value", valueBasis: "Value based on", donation: "Gift is",
  workBy: "Who does the work", requests: "Requests", referredBy: "Referred by", interests: "Would like to help with",
};
const MONEY_FIELDS = new Set(["amount", "estimatedValue"]);

// Pacific date, YYYY-MM-DD (what the Tracker's date fields hold).
function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function show(k: string, v: unknown): string {
  if (Array.isArray(v)) return v.join(", ");
  if (v === true) return "Yes";
  if (v === false) return "No";
  if (MONEY_FIELDS.has(k)) return Number(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
  return String(v);
}

export function noteFor(kind: string, data: Record<string, unknown>, date = today()): string {
  const lines = Object.entries(data).map(([k, v]) => `${LABELS[k] || k}: ${show(k, v)}`);
  return `From the website (${FORMS[kind]?.label || kind}, ${date}):\n` + lines.join("\n");
}

function giftType(kind: string, data: Record<string, unknown>): string {
  if (kind === "pledge") return "Pledge";
  if (kind === "inkind") return "In-kind";
  if (kind === "gift") return /stock|shares|bond|mutual|fund/i.test(String(data.method || "")) ? "Stock" : "Cash";
  if (kind === "zeffy") return "Cash";
  return "";
}

function frequency(data: Record<string, unknown>): string {
  const f = String(data.frequency || "");
  if (/one|once|single/i.test(f)) return "One-time";
  if (/month/i.test(f)) return "Monthly";
  if (/quarter/i.test(f)) return "Quarterly";
  if (/annual|year/i.test(f) && !/semi/i.test(f)) return "Annual";
  return "";
}

function nextDonorId(ids: unknown[]): string {
  let max = 1000;
  ids.forEach((d) => { const m = /^NKU-(\d+)$/.exec(String(d || "")); if (m) max = Math.max(max, Number(m[1])); });
  return "NKU-" + (max + 1);
}

const uid = () => "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

export type DonorResult = { id: string; donorId: string; name: string; created: boolean };

// Adds (or updates) the donor for one submission. Runs in a transaction so two
// submissions at once can't take the same NKU- number.
export async function addDonorFromForm(db: Firestore, kind: string, data: Record<string, unknown>): Promise<DonorResult | null> {
  const isOrg = kind === "inkind" && !!data.company;
  const name = String((isOrg ? data.company : data.name) || data.email || "").trim();
  const email = String(data.email || "").trim().toLowerCase();
  if (!name && !email) return null;
  const note = noteFor(kind, data);
  const donors = db.collection("donors");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(donors.select("donorId", "email", "name", "phone", "address", "familyNotes"));
    const match = email ? snap.docs.find((d) => String(d.get("email") || "").trim().toLowerCase() === email) : undefined;

    if (match) {
      const upd: Record<string, unknown> = {};
      if (!String(match.get("phone") || "").trim() && data.phone) upd.phone = String(data.phone);
      if (!String(match.get("address") || "").trim() && data.address) upd.address = String(data.address);
      const notes = String(match.get("familyNotes") || "").trim();
      upd.familyNotes = (notes ? notes + "\n\n" : "") + note;
      tx.update(match.ref, upd);
      return { id: match.id, donorId: String(match.get("donorId") || ""), name: String(match.get("name") || name), created: false };
    }

    const id = uid();
    const donorId = nextDonorId(snap.docs.map((d) => d.get("donorId")));
    const rec: Record<string, unknown> = {
      donorId, type: isOrg ? "Organization" : "Individual", name, org: "",
      contactName: isOrg ? String(data.name || "") : "",
      email, phone: String(data.phone || ""), mobile: "", address: String(data.address || ""),
      preferred: "", accountOwner: "", priority: "Medium", status: "New",
      tags: ["Website"], linked: [], phaseTaskLinks: [], familyNotes: note, other: "",
      createdBy: "Website form", createdAt: today(),
    };
    const gt = giftType(kind, data);
    if (gt) rec.giftType = gt;
    const fq = frequency(data);
    if (fq) rec.frequency = fq;
    if (fq && fq !== "One-time" && typeof data.installments === "number") rec.freqCount = data.installments;
    tx.set(donors.doc(id), rec);
    // Amounts live apart from the record (see deploy/firebase-sync.js).
    const proposed = Number(data.amount ?? data.estimatedValue ?? 0) || 0;
    tx.set(donors.doc(id).collection("secure").doc("v"), { proposed });
    return { id, donorId, name, created: true };
  });
}
