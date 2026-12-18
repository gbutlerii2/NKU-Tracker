// Website forms -> the Tracker's Donors list.
//
// On by default, so the website's Admin > Forms & emails "Send form submissions
// to the NKU Tracker" switch turns it on and off. Admins can also switch it off
// in the Website inbox (inbox.html); the setting lives in Firestore private/webforms:
//   { addDonors: boolean, kinds: string[] }   kinds = which forms add donors
// When it is on, a submission of one of those forms also becomes a donor
// (Gerry, 2026-12-18):
//   - if the donor already exists (same email, or same name), nothing is
//     added or changed;
//   - otherwise a new donor is created from the form's details (status New,
//     tag "Website", the amount mentioned as the potential gift) with Notes
//     reading "added from northkitsapunited.com form".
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
  // On unless an admin turned it off: the website's own "Send form submissions
  // to the NKU Tracker" switch is the main on/off (Gerry, 2026-12-18).
  return { addDonors: x.addDonors !== false, kinds };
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

export const DONOR_NOTE = "added from northkitsapunited.com form";

// Pacific date, YYYY-MM-DD (what the Tracker's date fields hold).
function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

const norm = (v: unknown) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");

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

// Creates the donor for one submission unless they already exist. Runs in a
// transaction so two submissions at once can't take the same NKU- number.
export async function addDonorFromForm(db: Firestore, kind: string, data: Record<string, unknown>): Promise<DonorResult | null> {
  const isOrg = kind === "inkind" && !!data.company;
  const name = String((isOrg ? data.company : data.name) || "").trim();
  const email = norm(data.email);
  if (!name) return null; // a donor needs a name (the Updates list form only has an email)
  const donors = db.collection("donors");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(donors.select("donorId", "email", "name"));
    const match = snap.docs.find((d) => (email && norm(d.get("email")) === email) || norm(d.get("name")) === norm(name));
    if (match) return { id: match.id, donorId: String(match.get("donorId") || ""), name: String(match.get("name") || name), created: false };

    const id = uid();
    const donorId = nextDonorId(snap.docs.map((d) => d.get("donorId")));
    const rec: Record<string, unknown> = {
      donorId, type: isOrg ? "Organization" : "Individual", name, org: "",
      contactName: isOrg ? String(data.name || "") : "",
      email, phone: String(data.phone || ""), mobile: "", address: String(data.address || ""),
      preferred: "", accountOwner: "", priority: "Medium", status: "New",
      tags: ["Website"], linked: [], phaseTaskLinks: [], familyNotes: DONOR_NOTE, other: "",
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
