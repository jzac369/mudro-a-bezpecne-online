const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { getStorage } = require("firebase-admin/storage");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
// Ťažké knižnice sa načítavajú až pri prvom použití. Firebase má na
// analýzu tohto súboru pri nasadení limit 10 sekúnd a so všetkými
// načítanými hore sa doň prestávalo vojsť — nasadenie potom padalo na
// "Cannot determine backend specification. Timeout after 10000."
// Každá z nich sa pritom používa na jedinom mieste.
let _pdfkit = null, _qrcode = null, _nodemailer = null, _archiver = null;
const lazyPdfkit = () => (_pdfkit || (_pdfkit = require("pdfkit")));
const lazyQrcode = () => (_qrcode || (_qrcode = require("qrcode")));
const lazyNodemailer = () => (_nodemailer || (_nodemailer = require("nodemailer")));
const lazyArchiver = () => (_archiver || (_archiver = require("archiver")));
const dns = require("dns").promises;
const crypto = require("crypto");
// Rovnaké dáta kurzov (vrátane správnych odpovedí kvízu), aké používa
// prehliadač — kopírované sem z public/data/workshops.js pri každom
// nasadení (pozri firebase.json "predeploy"), aby server vedel kvíz
// vyhodnotiť nezávisle od klienta.
const WORKSHOPS_QUIZ = require("./data/workshops.js");

setGlobalOptions({ region: "europe-west1", maxInstances: 10 });

function escapeHtmlServer(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

initializeApp();
const db = getFirestore();

// Kľúče k platobnej bráne. Do kódu ani do databázy sa nikdy neukladajú —
// nastavujú sa príkazom `firebase functions:secrets:set`.
const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
// Najnižšia suma, akú platobná brána prijme (limit Stripe pre euro).
const STRIPE_MIN_AMOUNT_EUR = 0.5;
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
// Token na CITANIE bankoveho vypisu z Fio banky (internetbanking -> Nastavenia -> API).
const FIO_API_TOKEN = defineSecret("FIO_API_TOKEN");

// Písmená bez I/O — vylúčené kvôli zámene s 1/0 pri prepise kódu z papiera.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const DEFAULT_SETTINGS = {
  inactivityMinutes: 5,
  codeValidityDays: 90,
  maxLoginsPerCode: 0, // 0 = neobmedzené
  maxFailedAttempts: 5, // 0 = vypnuté
  lockoutMinutes: 15,
  groupDiscountMinSize: 0, // 0 = vypnuté
  groupDiscountPercent: 0,
  staleOrderDays: 3,
  remindNeverLoggedEnabled: false,
  remindNeverLoggedDays: 3,
  remindUnfinishedEnabled: false,
  remindUnfinishedDays: 7,
  staleOrderEmailEnabled: false,
  cardPaymentEnabled: false, // platba kartou cez Stripe
  notifyEmail: "",
  // --- Affiliate program ---
  // Ochranná lehota: provízia sa považuje za schválenú až po tomto počte dní
  // od zaplatenia, aby sa nevyplácala z objednávky, ktorá sa ešte môže vrátiť.
  affiliateHoldDays: 14,
  affiliateMinPayout: 20, // € — pod túto sumu sa provízia nevypláca
  affiliateTermsVersion: 1,
  affiliateTermsUrl: "partnerske-podmienky.html",
  // --- Bankovy vypis z Fio banky ---
  fioSyncEnabled: true,      // stahovanie vypisu kazdych 5 minut
  fioAutoIssueEnabled: true, // vydat kody sam, ked sedi VS aj suma
  fioLookbackDays: 14,       // ako daleko dozadu sa pytat na pohyby
};

const MAX_REMINDERS_PER_RUN = 50; // bezpečnostný strop na jedno spustenie

const DEFAULT_CONSULTATION_SETTINGS = {
  enabled: false,
  price30: 15,
  price60: 25,
  meetingLink: "",
  availability: [], // [{ weekday: 1-7 (1=pondelok), start:"09:00", end:"12:00" }]
};

async function getConsultationSettings() {
  const snap = await db.collection("settings").doc("consultations").get();
  return Object.assign({}, DEFAULT_CONSULTATION_SETTINGS, snap.exists ? snap.data() : {});
}

function weekdayOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const js = d.getDay(); // 0 = nedeľa
  return js === 0 ? 7 : js;
}

function timeToMinutes(t) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function minutesToTime(m) {
  const h = Math.floor(m / 60), mm = m % 60;
  return String(h).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

/**
 * Pre daný dátum a dĺžku konzultácie vypočíta voľné termíny z týždennej
 * dostupnosti (availability) po odčítaní už existujúcich (nezrušených)
 * rezervácií daného dňa.
 */
function computeFreeSlots(dateStr, durationMin, availability, existingBookings) {
  const wd = weekdayOf(dateStr);
  const windows = (availability || []).filter((a) => a.weekday === wd);
  const busy = existingBookings.map((b) => ({ start: timeToMinutes(b.startTime), end: timeToMinutes(b.endTime) }));
  const slots = [];
  windows.forEach((w) => {
    let cursor = timeToMinutes(w.start);
    const end = timeToMinutes(w.end);
    while (cursor + durationMin <= end) {
      const slotEnd = cursor + durationMin;
      const overlaps = busy.some((b) => cursor < b.end && slotEnd > b.start);
      if (!overlaps) slots.push({ start: minutesToTime(cursor), end: minutesToTime(slotEnd) });
      cursor += durationMin;
    }
  });
  return slots;
}


// Po zaplatení sa účastník vracia späť na našu stránku. Adresu prijímame
// z prehliadača, preto ju porovnáme so zoznamom povolených domén — inak by
// sa cez ňu dal niekto presmerovať na cudziu stránku.
const ALLOWED_RETURN_ORIGINS = [
  "https://jzac369.github.io/mudro-a-bezpecne-online",
  "https://kurzy.digistart.sk",
  "https://www.kurzy.digistart.sk",
];

function pickAllowedOrigin(candidate) {
  if (typeof candidate === "string") {
    const clean = candidate.replace(/\/+$/, "");
    if (ALLOWED_RETURN_ORIGINS.includes(clean)) return clean;
  }
  return ALLOWED_RETURN_ORIGINS[0];
}

async function getSettings() {
  const snap = await db.collection("settings").doc("general").get();
  return Object.assign({}, DEFAULT_SETTINGS, snap.exists ? snap.data() : {});
}

// settings/general obsahuje aj citlivé prevádzkové údaje (napr. hranicu
// pre blokovanie po zlyhaných prihláseniach — jej zverejnenie by útočníkovi
// pomohlo naladiť si útok tesne pod ňu), preto ho verejné, neprihlásené
// stránky nesmú čítať priamo. Zopár polí z neho je ale nutne verejných
// (režim údržby, platobné údaje na bankový prevod) — tie preto po každej
// zmene automaticky prekopírujeme do samostatného, skutočne verejného
// dokumentu settings/public.
exports.syncPublicSettings = onDocumentWritten("settings/general", async (event) => {
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : {};
  await db.collection("settings").doc("public").set({
    maintenanceMode: !!after.maintenanceMode,
    transferDisabled: !!after.transferDisabled,
    invoiceIban: after.invoiceIban || "",
    invoiceEmail: after.invoiceEmail || "",
    invoicePhone: after.invoicePhone || "",
    // Logo potrebujú aj neprihlásené stránky (hlavička webu), preto patrí
    // medzi verejné údaje — inak by sa nahraté logo prejavilo len na certifikáte.
    orgLogoUrl: after.orgLogoUrl || "",
  });
});

function generateRandomCode() {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

async function issueUniqueCode() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateRandomCode();
    const existing = await db.collection("accessCodes").doc(code).get();
    if (!existing.exists) return code;
  }
  throw new HttpsError("resource-exhausted", "Nepodarilo sa vygenerovať unikátny kód, skús znova.");
}

// Banky pracujú so znakovou sadou SEPA, ktorá diakritiku nepozná — text
// s mäkčeňmi buď orežú, alebo ho odmietnu. Do poznámky pre príjemcu preto
// posielame meno bez diakritiky, aby prišlo v čitateľnej podobe.
function stripDiacritics(text) {
  return String(text == null ? "" : text)
    .normalize("NFD")                    // "š" -> "s" + mäkčeň ako samostatný znak
    .replace(/[̀-ͯ]/g, "")     // samotné mäkčene a dĺžne preč
    .replace(/[^\x20-\x7e]/g, "")        // čokoľvek mimo základnej ASCII preč
    .replace(/\s+/g, " ")
    .trim();
}

// "1 deň / 2 dni / 5 dní" — bez toho vychádzali vety typu "staršie ako 3 dní".
function dayWord(count) {
  const n = Math.abs(Number(count) || 0);
  if (n === 1) return "deň";
  if (n >= 2 && n <= 4) return "dni";
  return "dní";
}

// Dátum v tvare, ktorý sa dá prečítať — "2026-09-25" nikomu nič nepovie.
function formatSkDate(isoDate) {
  const m = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(isoDate || "");
  const months = ["januára", "februára", "marca", "apríla", "mája", "júna",
    "júla", "augusta", "septembra", "októbra", "novembra", "decembra"];
  return Number(m[3]) + ". " + months[Number(m[2]) - 1] + " " + m[1];
}

function fullName(firstName, lastName) {
  return [firstName, lastName].filter(Boolean).join(" ").trim();
}

/**
 * Vytvorí objednávku so stavom "pending_payment" a vlastným variabilným
 * symbolom pre bankový prevod. Volané z verejnej objednávkovej stránky.
 * Podporuje skupinovú objednávku (participants — ďalší účastníci nad rámec
 * hlavného objednávateľa) a voliteľný zľavový kupón.
 */
exports.createOrder = onCall(async (request) => {
  const { firstName, lastName, email, workshopId, participants, couponCode, utm, geo, client, gift } = request.data || {};
  if (!firstName || !lastName || !email || !workshopId) {
    throw new HttpsError("invalid-argument", "Chýba meno, priezvisko, e-mail alebo kurz.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
    throw new HttpsError("invalid-argument", "Zadaná e-mailová adresa nie je platná.");
  }
  await enforceRateLimit("createOrder", getRequestIp(request), 10, 30);

  const workshopSnap = await db.collection("workshops").doc(workshopId).get();
  if (!workshopSnap.exists) {
    throw new HttpsError("not-found", "Zvolený kurz neexistuje.");
  }
  const basePrice = Number(workshopSnap.data().price) || 0;

  const cleanParticipants = Array.isArray(participants)
    ? participants
        .filter((p) => p && p.firstName && p.lastName)
        .map((p) => ({ firstName: String(p.firstName).trim(), lastName: String(p.lastName).trim() }))
        .slice(0, 19) // rozumný strop
    : [];
  const groupSize = 1 + cleanParticipants.length;

  const settings = await getSettings();

  let unitPrice = basePrice;
  let discountNote = null;
  const baseAmount = Math.round(basePrice * groupSize * 100) / 100;
  let groupDiscountPercent = 0;

  // Skupinová zľava (ak je zapnutá a počet účastníkov ju dosahuje).
  if (settings.groupDiscountMinSize > 0 && groupSize >= settings.groupDiscountMinSize && settings.groupDiscountPercent > 0) {
    unitPrice = unitPrice * (1 - settings.groupDiscountPercent / 100);
    discountNote = "skupinová zľava " + settings.groupDiscountPercent + " %";
    groupDiscountPercent = settings.groupDiscountPercent;
  }

  let amount = Math.round(unitPrice * groupSize * 100) / 100;
  const groupDiscountAmount = Math.round((baseAmount - amount) * 100) / 100;

  // Zľavový kód — overí sa a jeho použitie sa započíta atomicky (transakcia
  // chráni pred súbežným prekročením limitu maxUses pri viacerých objednávkach naraz).
  let couponApplied = null;
  let couponDiscountAmount = 0;
  // Neplatný kód sa doteraz ticho ignoroval — zákazník bol presvedčený,
  // že zľavu dostal, a zaplatil plnú sumu. Preto ho musíme vrátiť späť.
  let couponRejected = null;
  if (couponCode) {
    const codeId = String(couponCode).trim().toUpperCase();
    if (codeId) {
      try {
        const codeRef = db.collection("discountCodes").doc(codeId);
        // Kód sa započíta (pre affiliate štatistiky aj usedCount), aj keď
        // je jeho hodnota 0 % / 0 € — partnerský kód môže slúžiť len na
        // sledovanie provízie bez toho, aby dával zákazníkovi zľavu.
        const result = await db.runTransaction(async (tx) => {
          const codeSnap = await tx.get(codeRef);
          if (!codeSnap.exists) return { valid: false };
          const c = codeSnap.data();
          if (!c.active) return { valid: false };
          const today = new Date().toISOString().slice(0, 10);
          if (c.validFrom && today < c.validFrom) return { valid: false };
          if (c.validUntil && today > c.validUntil) return { valid: false };
          if (c.appliesTo && c.appliesTo !== "all" && c.appliesTo !== workshopId) return { valid: false };
          if (c.maxUses > 0 && (c.usedCount || 0) >= c.maxUses) return { valid: false };

          const raw = c.type === "fixed" ? Number(c.value) : amount * (Number(c.value) / 100);
          const discount = Math.round(Math.min(Math.max(raw, 0), amount) * 100) / 100;
          tx.update(codeRef, { usedCount: FieldValue.increment(1) });
          return { valid: true, discount };
        });
        if (result.valid) {
          amount = Math.round((amount - result.discount) * 100) / 100;
          couponApplied = codeId;
          couponDiscountAmount = result.discount;
        } else {
          couponRejected = codeId;
        }
      } catch (err) {
        console.error("Overenie zľavového kódu zlyhalo:", err);
      }
    }
  }

  const orderRef = db.collection("orders").doc();
  // Číslo faktúry sa prideľuje hneď pri vytvorení objednávky (nie až pri
  // vystavení faktúry), aby variabilný symbol na platobných pokynoch bol
  // od začiatku ten istý, aký bude neskôr aj na faktúre/POZ dokumente.
  const invoiceNumber = await nextDocNumber("KU", "invoiceCounters");
  // Variabilný symbol je číslo faktúry bez predpony: KU260908001 -> 260908001.
  const variableSymbol = invoiceNumber.slice(2);

  await orderRef.set({
    name: fullName(firstName, lastName),
    firstName,
    lastName,
    email,
    workshopId,
    participants: cleanParticipants,
    groupSize,
    amount,
    baseAmount,
    groupDiscountPercent,
    groupDiscountAmount,
    discountNote,
    couponApplied,
    couponDiscountAmount,
    couponRejected,
    variableSymbol,
    invoiceNumber,
    status: "pending_payment",
    createdAt: FieldValue.serverTimestamp(),
    utm: utm && typeof utm === "object" ? {
      source: utm.source || null,
      medium: utm.medium || null,
      campaign: utm.campaign || null,
    } : null,
    geo: geo && typeof geo === "object" ? {
      ip: geo.ip || null,
      city: geo.city || null,
      region: geo.region || null,
      country: geo.country || null,
    } : null,
    client: client && typeof client === "object" ? {
      deviceType: client.deviceType || null,
      os: client.os || null,
      browser: client.browser || null,
      browserVersion: client.browserVersion || null,
      screenWidth: Number.isFinite(client.screenWidth) ? client.screenWidth : null,
      screenHeight: Number.isFinite(client.screenHeight) ? client.screenHeight : null,
      referrer: typeof client.referrer === "string" ? client.referrer.slice(0, 500) : null,
    } : null,
    isGift: !!gift,
    // Stropy sedia s formulárom (40 / 200) a nechávajú malú rezervu.
    // Poukaz má na oba údaje pevné miesto, dlhší text by sa naň nezmestil.
    giftRecipientName: gift && typeof gift.recipientName === "string" ? gift.recipientName.slice(0, 60) : null,
    giftMessage: gift && typeof gift.message === "string" ? gift.message.slice(0, 260) : null,
  });

  // Zľava na 100 % — pýtať za takú objednávku platbu nedáva zmysel a
  // platobná brána sumu 0 € ani neprijme. Kódy vydáme rovno.
  let freeOrder = false;
  if (amount <= 0) {
    try {
      await issueCodesForOrder(orderRef.id, "free", { freeOrder: true });
      freeOrder = true;
    } catch (err) {
      // Keď vydanie zlyhá, objednávka zostane čakať a vybaví sa z admin zóny.
      console.error("Vydanie kódov pre objednávku zadarmo zlyhalo:", err);
    }
  }

  return {
    orderId: orderRef.id,
    free: freeOrder,
    variableSymbol,
    amount,
    // Kartu ponúkneme len vtedy, keď je platba kartou zapnutá v nastaveniach.
    cardPaymentAvailable: settings.cardPaymentEnabled === true,
    transferDisabled: settings.transferDisabled === true,
    breakdown: {
      basePrice,
      groupSize,
      baseAmount,
      groupDiscountPercent,
      groupDiscountAmount,
      couponCode: couponApplied,
      couponDiscountAmount,
      couponRejected,
      finalAmount: amount,
    },
  };
});

/**
 * Vydá prístupové kódy pre objednávku a pošle ich e-mailom.
 *
 * Funkcia je zámerne idempotentná: objednávku si najprv „zaberie“
 * v transakcii, takže ani dve súbežné volania (napríklad webhook doručený
 * dvakrát, čo Stripe bežne robí) nevydajú kódy dvakrát. Ak by vydávanie
 * neskôr zlyhalo, stav sa vráti späť na čakajúcu platbu, aby sa dalo
 * zopakovať z admin zóny.
 */
async function issueCodesForOrder(orderId, paymentMethod, extra) {
  const orderRef = db.collection("orders").doc(orderId);

  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return { missing: true };
    const data = snap.data();
    if (data.status !== "pending_payment") {
      return { order: data, alreadyHandled: true };
    }
    tx.update(orderRef, Object.assign({
      status: "code_sent",
      paidAt: FieldValue.serverTimestamp(),
      codeIssuedAt: FieldValue.serverTimestamp(),
      paymentMethod,
    }, extra || {}));
    return { order: data, alreadyHandled: false };
  });

  if (claim.missing) {
    throw new HttpsError("not-found", "Objednávka neexistuje.");
  }
  if (claim.alreadyHandled) {
    // Kódy už boli vydané skôr — vrátime tie existujúce.
    const existing = await db.collection("accessCodes").where("orderId", "==", orderId).get();
    return { codes: existing.docs.map((d) => d.id), alreadyIssued: true };
  }

  const order = claim.order;
  try {
    const participantsList = [
      { firstName: order.firstName || order.name, lastName: order.lastName || "" },
      ...(Array.isArray(order.participants) ? order.participants : []),
    ];

    const codes = [];
    for (const p of participantsList) {
      const code = await issueUniqueCode();
      await db.collection("accessCodes").doc(code).set({
        code,
        workshopId: order.workshopId,
        orderId,
        firstName: p.firstName,
        lastName: p.lastName,
        participantName: fullName(p.firstName, p.lastName),
        createdAt: FieldValue.serverTimestamp(),
        active: true,
      });
      codes.push(code);
    }

    await sendWelcomeSmtpEmail({
      to: order.email,
      name: order.firstName || order.name,
      codes,
      workshopId: order.workshopId,
    });

    // Darčekový poukaz odchádza sám hneď po úhrade — presne to sľubuje
    // text pri objednávke. Zámerne v try/catch: keby odoslanie poukazu
    // zlyhalo, prístupový kód už je vydaný a e-mail s ním odoslaný,
    // objednávku nesmieme kvôli poukazu vrátiť medzi čakajúce. Poukaz sa
    // dá kedykoľvek poslať znova z admin zóny.
    if (order.isGift && codes[0]) {
      try {
        await buildAndSendGiftVoucher(orderId, order, codes[0], null);
      } catch (err) {
        console.error("Automatické odoslanie darčekového poukazu zlyhalo:", err);
        try {
          await logOrderEvent(orderId, "Automatické odoslanie darčekového poukazu zlyhalo — pošlite ho prosím ručne.", "systém");
        } catch (logErr) { /* zápis do logu nesmie nič zhodiť */ }
      }
    }

    return { codes, alreadyIssued: false };
  } catch (err) {
    // Objednávku vrátime medzi čakajúce, nech sa dá vydanie zopakovať.
    console.error("Vydanie kódov zlyhalo, vraciam objednávku medzi čakajúce:", err);
    await orderRef.update({
      status: "pending_payment",
      codeIssueError: String(err && err.message ? err.message : err).slice(0, 500),
    });
    throw err;
  }
}

/**
 * Označí objednávku ako uhradenú a vygeneruje prístupový kód pre každého
 * účastníka objednávky (hlavný objednávateľ + prípadní ďalší v skupine).
 * Volané z admin zóny (ručné spárovanie prevodu) alebo z platobného
 * webhooku (fáza 2 — platba kartou).
 */
exports.markOrderPaid = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže potvrdiť platbu.");
  }

  const { orderId, paymentMethod } = request.data || {};
  if (!["card", "transfer", "cash"].includes(paymentMethod)) {
    throw new HttpsError("invalid-argument", "Neplatný spôsob úhrady.");
  }
  const result = await issueCodesForOrder(orderId, paymentMethod);
  if (result.alreadyIssued) {
    throw new HttpsError("failed-precondition", "Táto objednávka už bola spracovaná.");
  }
  return { codes: result.codes };
});

/**
 * Ručné vygenerovanie kódu z admin zóny (darčekové poukazy, opravy,
 * testovanie) — bez naviazania na objednávku.
 */
exports.generateCode = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže generovať kódy.");
  }
  const { workshopId, firstName, lastName, email } = request.data || {};
  if (!workshopId || !firstName) {
    throw new HttpsError("invalid-argument", "Chýba kurz alebo meno účastníka.");
  }
  const participantName = fullName(firstName, lastName || "");

  // Ručne vydaný kód nie je predaj — nikto zaň nezaplatil. Objednávka preto
  // dostane nulovú sumu, aby ručné kódy nezvyšovali tržby v prehľadoch.
  const amount = 0;

  // Vytvoríme aj objednávku, aby sa ručne vygenerovaný kód zobrazil
  // v admin zóne v Registráciách rovnako ako bežná (uhradená) rezervácia.
  const orderRef = db.collection("orders").doc();
  const now = FieldValue.serverTimestamp();
  await orderRef.set({
    name: participantName,
    firstName,
    lastName: lastName || "",
    email: email || "",
    workshopId,
    amount,
    variableSymbol: null,
    status: "code_sent",
    createdAt: now,
    paidAt: now,
    codeIssuedAt: now,
    manual: true,
  });

  const code = await issueUniqueCode();
  await db.collection("accessCodes").doc(code).set({
    code,
    workshopId,
    orderId: orderRef.id,
    firstName,
    lastName: lastName || "",
    participantName,
    createdAt: FieldValue.serverTimestamp(),
    active: true,
  });

  if (email) {
    await sendWelcomeSmtpEmail({ to: email, name: firstName, codes: [code], workshopId });
  }

  return { code };
});

/**
 * Overí meno + kód a vydá custom token s claimami `codeId` a `workshopId`,
 * ktorý front-end použije na signInWithCustomToken (bez hesla). Zároveň
 * kontroluje platnosť kódu (dni od vydania) a limit počtu prihlásení,
 * ak sú tieto obmedzenia v nastaveniach zapnuté.
 */
// Cloud Run (na ktorom bežia tieto funkcie) posúva požiadavku cez svoj
// vlastný front-end proxy, ktorý na koniec X-Forwarded-For reťazca VŽDY
// pripojí skutočnú IP adresu volajúceho — to je jediná hodnota v tomto
// reťazci, ktorú si klient nemôže sfalšovať (skorší, klientom poslaný
// obsah hlavičky ostáva pred ňou zachovaný). Preto berieme POSLEDNÚ
// hodnotu, nie prvú — prvá by bola úplne pod kontrolou volajúceho a dala
// by sa ňou obísť blokovanie po opakovaných zlyhaných pokusoch.
function getRequestIp(request) {
  const req = request.rawRequest;
  if (!req) return "unknown";
  const forwarded = req.headers && req.headers["x-forwarded-for"];
  if (forwarded) {
    const parts = String(forwarded).split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.ip || "unknown";
}

/**
 * Jednoduchý limit počtu volaní za časové okno, podľa ľubovoľného kľúča
 * (typicky IP adresa) — chráni verejné, neprihlásené funkcie (objednávka,
 * rezervácia konzultácie, opätovné poslanie kódu) pred zahltením/zneužitím
 * na rozosielanie hromadnej pošty cez náš vlastný SMTP účet. Pri prekročení
 * vyhodí HttpsError("resource-exhausted", ...).
 */
async function enforceRateLimit(bucket, key, maxPerWindow, windowMinutes) {
  const safeKey = Buffer.from(String(key || "unknown")).toString("hex").slice(0, 150);
  const ref = db.collection("rateLimits").doc(bucket + "_" + safeKey);
  const windowMs = windowMinutes * 60 * 1000;
  let limited = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const prev = snap.exists ? snap.data() : null;
    const stillInWindow = prev && prev.windowStart && (now - prev.windowStart.toDate().getTime()) < windowMs;
    const count = (stillInWindow ? prev.count : 0) + 1;
    if (count > maxPerWindow) {
      limited = true;
      return;
    }
    tx.set(ref, {
      count,
      windowStart: stillInWindow ? prev.windowStart : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  if (limited) {
    throw new HttpsError("resource-exhausted", "Príliš veľa požiadaviek z vášho pripojenia. Skúste to prosím znova o chvíľu.");
  }
}

exports.verifyCode = onCall(async (request) => {
  const { name, code } = request.data || {};
  if (!name || !code) {
    throw new HttpsError("invalid-argument", "Zadaj meno aj prístupový kód.");
  }

  const settings = await getSettings();
  const ip = getRequestIp(request);
  const attemptRef = db.collection("loginAttempts").doc(Buffer.from(ip).toString("hex").slice(0, 200));

  if (settings.maxFailedAttempts > 0) {
    const attemptSnap = await attemptRef.get();
    if (attemptSnap.exists) {
      const a = attemptSnap.data();
      if (a.lockedUntil && a.lockedUntil.toDate() > new Date()) {
        throw new HttpsError("resource-exhausted", "Príliš veľa nesprávnych pokusov. Skúste to prosím znova o pár minút.");
      }
    }
  }

  const normalizedCode = String(code).trim().toUpperCase();
  const codeSnap = await db.collection("accessCodes").doc(normalizedCode).get();

  // Existujúci, ale deaktivovaný kód nie je pokus o uhádnutie kódu — nerátame
  // ho do ochrany pred brute-force a vraciame samostatnú, zrozumiteľnú správu.
  if (codeSnap.exists && codeSnap.data().active === false) {
    throw new HttpsError(
      "permission-denied",
      "Váš prístup ku kurzu je dočasne obmedzený. Kontaktujte nás prosím na info@digistart.sk a uveďte svoj prístupový kód " + normalizedCode + " — radi vám pomôžeme.",
      { reason: "deactivated", code: normalizedCode }
    );
  }

  if (!codeSnap.exists) {
    if (settings.maxFailedAttempts > 0) {
      await db.runTransaction(async (tx) => {
        const cur = await tx.get(attemptRef);
        const now = Date.now();
        const windowMs = settings.lockoutMinutes * 60 * 1000;
        const prev = cur.exists ? cur.data() : null;
        const stillInWindow = prev && prev.windowStart && (now - prev.windowStart.toDate().getTime()) < windowMs;
        const count = (stillInWindow ? prev.count : 0) + 1;
        const patch = {
          ip,
          count,
          lastCode: normalizedCode,
          lastAttemptAt: FieldValue.serverTimestamp(),
          windowStart: stillInWindow ? prev.windowStart : FieldValue.serverTimestamp(),
        };
        if (count >= settings.maxFailedAttempts) {
          patch.lockedUntil = new Date(now + windowMs);
        }
        tx.set(attemptRef, patch, { merge: true });
      });
    }
    throw new HttpsError("not-found", "Kód nie je platný. Skontroluj prosím jeho zápis.");
  }

  if (settings.maxFailedAttempts > 0) {
    await attemptRef.set({ count: 0, lockedUntil: null }, { merge: true });
  }

  const codeData = codeSnap.data();

  if (settings.codeValidityDays > 0 && codeData.createdAt) {
    const ageMs = Date.now() - codeData.createdAt.toDate().getTime();
    const maxMs = settings.codeValidityDays * 24 * 3600 * 1000;
    if (ageMs > maxMs) {
      throw new HttpsError("permission-denied", "Platnosť tohto prístupového kódu vypršala. Kontaktujte nás, radi vám vystavíme nový.");
    }
  }

  if (settings.maxLoginsPerCode > 0) {
    const sessionsSnap = await db.collection("sessions").where("codeId", "==", normalizedCode).limit(settings.maxLoginsPerCode + 1).get();
    if (sessionsSnap.size >= settings.maxLoginsPerCode) {
      throw new HttpsError("permission-denied", "Tento kód už dosiahol maximálny povolený počet prihlásení.");
    }
  }

  const token = await getAuth().createCustomToken(normalizedCode, {
    codeId: normalizedCode,
    workshopId: codeData.workshopId,
  });

  return {
    token,
    workshopId: codeData.workshopId,
    participantName: codeData.participantName,
    firstName: codeData.firstName || (codeData.participantName || "").split(" ")[0],
  };
});

/**
 * Opätovné odoslanie kódu, keď si ho účastník nevie nájsť. Vyhľadá podľa
 * e-mailu poslednú uhradenú objednávku a pošle príslušné kódy znova (celú
 * skupinu, ak išlo o skupinovú objednávku).
 * Odpoveď je zámerne rovnaká pri úspechu aj neúspechu, aby sa cez formulár
 * nedalo zisťovať, ktoré e-maily sú v systéme zaregistrované.
 */
exports.resendCode = onCall(async (request) => {
  const { email } = request.data || {};
  if (!email) throw new HttpsError("invalid-argument", "Zadaj e-mail.");
  await enforceRateLimit("resendCode", getRequestIp(request), 5, 30);

  const ordersSnap = await db
    .collection("orders")
    .where("email", "==", email)
    .where("status", "==", "code_sent")
    .orderBy("codeIssuedAt", "desc")
    .limit(1)
    .get();

  if (!ordersSnap.empty) {
    const orderId = ordersSnap.docs[0].id;
    const order = ordersSnap.docs[0].data();
    const codesSnap = await db
      .collection("accessCodes")
      .where("orderId", "==", orderId)
      .get();
    if (!codesSnap.empty) {
      const codes = codesSnap.docs.map((d) => d.data().code);
      await sendWelcomeSmtpEmail({ to: email, name: order.firstName || order.name, codes, workshopId: order.workshopId });
      await logOrderEvent(orderId, "Účastník požiadal o opätovné poslanie kódu („Nemôžem nájsť svoj kód“).", email);
    }
  }

  return { ok: true };
});

/**
 * Vytvorí nový administrátorský účet (alebo povýši existujúci) —
 * volateľné iba existujúcim administrátorom.
 */
exports.createAdmin = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže pridávať ďalších administrátorov.");
  }
  const { email, password } = request.data || {};
  if (!email || !password || password.length < 6) {
    throw new HttpsError("invalid-argument", "Zadaj e-mail a heslo (aspoň 6 znakov).");
  }

  let user;
  try {
    user = await getAuth().getUserByEmail(email);
    // Bezpečnostná poistka: ak tento e-mail už patrí inému typu účtu
    // (napr. affiliate partnerovi), nepovýšime ho ticho na admina —
    // taký účet by si ponechal heslo, ktoré pozná pôvodný (nižšie
    // dôveryhodný) vlastník. Rovnaká poistka, akú má createAffiliateLogin
    // v opačnom smere.
    if (user.customClaims && user.customClaims.admin !== true && Object.keys(user.customClaims).length > 0) {
      throw new HttpsError(
        "failed-precondition",
        "Tento e-mail už patrí inému typu účtu (napr. partnerskému). Použite prosím iný e-mail pre nový administrátorský účet."
      );
    }
    await getAuth().updateUser(user.uid, { password });
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    user = await getAuth().createUser({ email, password });
  }
  await getAuth().setCustomUserClaims(user.uid, { admin: true });

  return { uid: user.uid };
});

/**
 * Vytvorí (alebo obnoví heslo) prihlasovací účet pre affiliate partnera.
 * Partner sa potom prihlasuje na tej istej adrese ako administrátor
 * (/admin/), ale s vlastným claimom "affiliateCode" namiesto "admin" —
 * na strane klienta ho to nasmeruje do obmedzeného partnerského pohľadu.
 */
exports.createAffiliateLogin = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vytvárať partnerské prihlásenia.");
  }
  const { code, email, password } = request.data || {};
  if (!code || !email || !password || password.length < 6) {
    throw new HttpsError("invalid-argument", "Zadaj kód, e-mail a heslo (aspoň 6 znakov).");
  }
  const codeId = String(code).trim().toUpperCase();
  const codeRef = db.collection("discountCodes").doc(codeId);
  const codeSnap = await codeRef.get();
  if (!codeSnap.exists || !codeSnap.data().isAffiliate) {
    throw new HttpsError("not-found", "Partnerský kód sa nenašiel.");
  }

  let user;
  try {
    user = await getAuth().getUserByEmail(email);
    // Bezpečnostná poistka: nikdy neprepíšeme existujúci administrátorský účet.
    if (user.customClaims && user.customClaims.admin === true) {
      throw new HttpsError("failed-precondition", "Tento e-mail už patrí administrátorskému účtu.");
    }
    await getAuth().updateUser(user.uid, { password });
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    user = await getAuth().createUser({ email, password });
  }
  await getAuth().setCustomUserClaims(user.uid, { affiliateCode: codeId });
  await codeRef.set(
    { affiliateUid: user.uid, affiliateLoginEmail: email, affiliateLoginCreatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );

  return { uid: user.uid };
});

/**
 * Dáta pre partnerský (affiliate) portál — dostupné len prihlásenému
 * partnerovi, obmedzené na jeho vlastný kód. Zámerne vracia len súhrnné
 * údaje o objednávkach (dátum, kurz, suma, provízia) bez mena/e-mailu
 * zákazníka, aby sa k osobným údajom zákazníkov partner nedostal.
 */
exports.getAffiliatePortalStats = onCall(async (request) => {
  const code = request.auth?.token?.affiliateCode;
  if (!code) {
    throw new HttpsError("permission-denied", "Toto je dostupné len prihláseným partnerom.");
  }
  const codeSnap = await db.collection("discountCodes").doc(code).get();
  if (!codeSnap.exists) {
    throw new HttpsError("not-found", "Partnerský kód sa nenašiel.");
  }
  const c = codeSnap.data();
  const commissionPercent = Number(c.commissionPercent) || 0;
  const settings = await getSettings();
  const holdDays = Number(settings.affiliateHoldDays) || 0;
  const minPayout = Number(settings.affiliateMinPayout) || 0;

  const ordersSnap = await db.collection("orders").where("couponApplied", "==", code).where("status", "==", "code_sent").get();
  const orderDocs = ordersSnap.docs
    .map((d) => ({ id: d.id, data: d.data() }))
    .sort((a, b) => (b.data.paidAt ? b.data.paidAt.toMillis() : 0) - (a.data.paidAt ? a.data.paidAt.toMillis() : 0));

  // Prístupové kódy k objednávkam — do portálu ide len posledná trojica znakov,
  // aby partner vedel objednávku identifikovať pri reklamácii, ale nedostal
  // použiteľný kód. Meno zákazníka sa skracuje na krstné meno + iniciálu.
  const orderIds = orderDocs.map((o) => o.id);
  const codeByOrder = {};
  for (let i = 0; i < orderIds.length; i += 10) {
    const chunk = orderIds.slice(i, i + 10);
    const snap = await db.collection("accessCodes").where("orderId", "in", chunk).get();
    snap.forEach((d) => {
      const a = d.data();
      if (!codeByOrder[a.orderId]) codeByOrder[a.orderId] = String(a.code || d.id).slice(-3);
    });
  }

  const commissionOf = (amount) => Math.round((Number(amount) || 0) * (commissionPercent / 100) * 100) / 100;
  const holdMs = holdDays * 24 * 60 * 60 * 1000;
  const now = Date.now();

  // Už vyplatené provízie
  const payoutsSnap = await db.collection("affiliatePayouts").where("code", "==", code).get();
  const payouts = payoutsSnap.docs.map((d) => {
    const p = d.data();
    return {
      id: d.id,
      amount: Number(p.amount) || 0,
      paidAt: p.paidAt ? p.paidAt.toMillis() : null,
      periodTo: p.periodTo || null,
      note: p.note || "",
      orderCount: Number(p.orderCount) || 0,
    };
  }).sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0));
  const totalPaidOut = Math.round(payouts.reduce((s, p) => s + p.amount, 0) * 100) / 100;

  let totalRevenue = 0, approvedCommission = 0, pendingCommission = 0;
  const orders = orderDocs.map((o) => {
    const d = o.data;
    const amount = Number(d.amount) || 0;
    const commission = commissionOf(amount);
    const paidMs = d.paidAt ? d.paidAt.toMillis() : null;
    const approved = paidMs != null && (now - paidMs) >= holdMs;
    totalRevenue += amount;
    if (approved) approvedCommission += commission; else pendingCommission += commission;
    const first = (d.firstName || "").trim();
    const lastInitial = (d.lastName || "").trim().slice(0, 1);
    return {
      paidAt: paidMs,
      workshopId: d.workshopId,
      amount,
      commission,
      approved,
      approvedAt: paidMs != null ? paidMs + holdMs : null,
      customer: first ? first + (lastInitial ? " " + lastInitial.toUpperCase() + "." : "") : "—",
      codeTail: codeByOrder[o.id] || null,
      campaign: (d.utm && d.utm.campaign) || null,
    };
  });
  totalRevenue = Math.round(totalRevenue * 100) / 100;
  approvedCommission = Math.round(approvedCommission * 100) / 100;
  pendingCommission = Math.round(pendingCommission * 100) / 100;
  const totalCommission = Math.round((approvedCommission + pendingCommission) * 100) / 100;
  const availableToPay = Math.round(Math.max(approvedCommission - totalPaidOut, 0) * 100) / 100;

  const since30 = now - 30 * 24 * 60 * 60 * 1000;
  const orders30 = orders.filter((o) => o.paidAt && o.paidAt >= since30);
  const revenue30 = Math.round(orders30.reduce((s, o) => s + o.amount, 0) * 100) / 100;
  const commission30 = Math.round(orders30.reduce((s, o) => s + o.commission, 0) * 100) / 100;

  // Kliknutia na odkaz — počítadlá po dňoch a kampaniach
  const clicksSnap = await db.collection("affiliateClicks").where("code", "==", code).get();
  let clicksTotal = 0, clicks30 = 0;
  const clicksByCampaign = {};
  clicksSnap.forEach((d) => {
    const x = d.data();
    const n = Number(x.count) || 0;
    clicksTotal += n;
    if (x.day && new Date(x.day + "T00:00:00Z").getTime() >= since30) clicks30 += n;
    const camp = x.campaign || "";
    clicksByCampaign[camp] = (clicksByCampaign[camp] || 0) + n;
  });

  const ordersByCampaign = {};
  orders.forEach((o) => {
    const camp = o.campaign || "";
    if (!ordersByCampaign[camp]) ordersByCampaign[camp] = { orders: 0, revenue: 0, commission: 0 };
    ordersByCampaign[camp].orders++;
    ordersByCampaign[camp].revenue = Math.round((ordersByCampaign[camp].revenue + o.amount) * 100) / 100;
    ordersByCampaign[camp].commission = Math.round((ordersByCampaign[camp].commission + o.commission) * 100) / 100;
  });
  const campaigns = Object.keys(Object.assign({}, clicksByCampaign, ordersByCampaign)).map((name) => {
    const clicks = clicksByCampaign[name] || 0;
    const o = ordersByCampaign[name] || { orders: 0, revenue: 0, commission: 0 };
    return {
      name,
      clicks,
      orders: o.orders,
      revenue: o.revenue,
      commission: o.commission,
      conversion: clicks > 0 ? Math.round((o.orders / clicks) * 1000) / 10 : null,
    };
  }).sort((a, b) => b.orders - a.orders || b.clicks - a.clicks);

  const announcementsSnap = await db.collection("affiliateAnnouncements").where("active", "==", true).get();
  const announcements = announcementsSnap.docs.map((d) => {
    const a = d.data();
    return { id: d.id, title: a.title || "", body: a.body || "", publishedAt: a.publishedAt ? a.publishedAt.toMillis() : null };
  }).sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).slice(0, 5);

  const materialsSnap = await db.collection("affiliateMaterials").where("active", "==", true).get();
  const materials = materialsSnap.docs.map((d) => {
    const m = d.data();
    return { id: d.id, title: m.title || "", description: m.description || "", url: m.url || "", kind: m.kind || "file" };
  });

  return {
    code,
    name: c.affiliateName || "",
    commissionPercent,
    // Zľava, ktorú kód dáva zákazníkovi (partnerský kód môže dávať aj oboje).
    customerDiscount: Number(c.value) > 0 ? { type: c.type === "fixed" ? "fixed" : "percent", value: Number(c.value) } : null,
    holdDays,
    minPayout,
    totalOrders: orders.length,
    totalRevenue,
    totalCommission,
    approvedCommission,
    pendingCommission,
    totalPaidOut,
    availableToPay,
    payouts,
    orders30Count: orders30.length,
    revenue30,
    commission30,
    clicksTotal,
    clicks30,
    conversion: clicksTotal > 0 ? Math.round((orders.length / clicksTotal) * 1000) / 10 : null,
    campaigns,
    announcements,
    materials,
    payoutDetails: c.payoutDetails || null,
    termsVersion: Number(settings.affiliateTermsVersion) || 1,
    termsAcceptedVersion: Number(c.termsAcceptedVersion) || 0,
    termsAcceptedAt: c.termsAcceptedAt ? c.termsAcceptedAt.toMillis() : null,
    orders,
  };
});

/**
 * Partner potvrdí partnerské podmienky. Verzia sa ukladá, takže po ich zmene
 * si ich portál vyžiada znova.
 */
exports.acceptAffiliateTerms = onCall(async (request) => {
  const code = request.auth?.token?.affiliateCode;
  if (!code) throw new HttpsError("permission-denied", "Toto je dostupné len prihláseným partnerom.");
  const settings = await getSettings();
  await db.collection("discountCodes").doc(code).set({
    termsAcceptedVersion: Number(settings.affiliateTermsVersion) || 1,
    termsAcceptedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { ok: true };
});

/**
 * Partner si sám vyplní fakturačné údaje pre vyplatenie provízie.
 */
exports.saveAffiliatePayoutDetails = onCall(async (request) => {
  const code = request.auth?.token?.affiliateCode;
  if (!code) throw new HttpsError("permission-denied", "Toto je dostupné len prihláseným partnerom.");
  const d = request.data || {};
  const clean = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
  await db.collection("discountCodes").doc(code).set({
    payoutDetails: {
      fullName: clean(d.fullName, 120),
      address: clean(d.address, 200),
      ico: clean(d.ico, 30),
      dic: clean(d.dic, 30),
      iban: clean(d.iban, 40).toUpperCase(),
      isVatPayer: !!d.isVatPayer,
      updatedAt: Date.now(),
    },
  }, { merge: true });
  return { ok: true };
});

/**
 * Zaznamená vyplatenie provízie partnerovi. Sumu zadáva administrátor —
 * zámerne sa neodpisuje automaticky z konkrétnych objednávok, aby sa dala
 * vyplatiť aj čiastka alebo oprava.
 */
exports.recordAffiliatePayout = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže zaznamenať vyplatenie provízie.");
  }
  const d = request.data || {};
  const code = String(d.code || "").trim().toUpperCase();
  const amount = Math.round(Number(d.amount) * 100) / 100;
  if (!code) throw new HttpsError("invalid-argument", "Chýba partnerský kód.");
  if (!(amount > 0)) throw new HttpsError("invalid-argument", "Suma musí byť väčšia než nula.");

  const ref = await db.collection("affiliatePayouts").add({
    code,
    amount,
    note: String(d.note || "").trim().slice(0, 300),
    periodTo: String(d.periodTo || "").slice(0, 10) || null,
    orderCount: Number(d.orderCount) || 0,
    paidAt: FieldValue.serverTimestamp(),
    createdBy: request.auth.token.email || "admin",
  });
  return { id: ref.id };
});

/**
 * Prehľad „kto je zrelý na vyplatenie“ naprieč všetkými partnermi naraz.
 * Bez neho by admin musel vyberať partnera po jednom a generovať podklad,
 * aby vôbec zistil, či niečo má.
 */
exports.getAffiliatePayoutOverview = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Toto je dostupné len administrátorovi.");
  }
  const settings = await getSettings();
  const holdMs = (Number(settings.affiliateHoldDays) || 0) * 24 * 60 * 60 * 1000;
  const minPayout = Number(settings.affiliateMinPayout) || 0;
  const now = Date.now();

  const codesSnap = await db.collection("discountCodes").where("isAffiliate", "==", true).get();
  const partners = {};
  codesSnap.forEach((d) => {
    const c = d.data();
    partners[d.id] = {
      code: d.id,
      name: c.affiliateName || "",
      email: c.affiliateEmail || "",
      commissionPercent: Number(c.commissionPercent) || 0,
      hasLogin: !!c.affiliateUid,
      hasPayoutDetails: !!(c.payoutDetails && c.payoutDetails.iban),
      iban: (c.payoutDetails && c.payoutDetails.iban) || "",
      approved: 0, pending: 0, paidOut: 0, approvedOrders: 0, oldestApprovedAt: null,
    };
  });
  if (!Object.keys(partners).length) return { partners: [], minPayout, holdDays: Number(settings.affiliateHoldDays) || 0 };

  // Jeden dotaz na všetky uhradené objednávky — kódov býva málo, ale
  // Firestore "in" zvláda najviac desať hodnôt, takže filtrujeme v pamäti.
  const ordersSnap = await db.collection("orders").where("status", "==", "code_sent").get();
  ordersSnap.forEach((d) => {
    const o = d.data();
    const p = partners[o.couponApplied];
    if (!p || !o.paidAt) return;
    const commission = Math.round((Number(o.amount) || 0) * (p.commissionPercent / 100) * 100) / 100;
    const paidMs = o.paidAt.toMillis();
    if ((now - paidMs) >= holdMs) {
      p.approved = Math.round((p.approved + commission) * 100) / 100;
      p.approvedOrders++;
      if (p.oldestApprovedAt == null || paidMs < p.oldestApprovedAt) p.oldestApprovedAt = paidMs;
    } else {
      p.pending = Math.round((p.pending + commission) * 100) / 100;
    }
  });

  const payoutsSnap = await db.collection("affiliatePayouts").get();
  payoutsSnap.forEach((d) => {
    const x = d.data();
    if (partners[x.code]) partners[x.code].paidOut = Math.round((partners[x.code].paidOut + (Number(x.amount) || 0)) * 100) / 100;
  });

  const list = Object.values(partners).map((p) => {
    const available = Math.round(Math.max(p.approved - p.paidOut, 0) * 100) / 100;
    return Object.assign({}, p, { available, eligible: available >= minPayout && available > 0 });
  }).sort((a, b) => b.available - a.available);

  return {
    partners: list,
    minPayout,
    holdDays: Number(settings.affiliateHoldDays) || 0,
    totalEligible: Math.round(list.filter((p) => p.eligible).reduce((s, p) => s + p.available, 0) * 100) / 100,
    eligibleCount: list.filter((p) => p.eligible).length,
  };
});

exports.deleteAffiliatePayout = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže mazať záznam o vyplatení.");
  }
  const id = String((request.data && request.data.id) || "").trim();
  if (!id) throw new HttpsError("invalid-argument", "Chýba identifikátor záznamu.");
  await db.collection("affiliatePayouts").doc(id).delete();
  return { ok: true };
});

/**
 * Podklad k vyplateniu provízie ako PDF. Dostupný administrátorovi aj
 * samotnému partnerovi (ten len k svojmu vlastnému kódu).
 */
exports.getAffiliatePayoutPdf = onCall(async (request) => {
  const isAdmin = request.auth?.token?.admin === true;
  const ownCode = request.auth?.token?.affiliateCode;
  const code = String((request.data && request.data.code) || ownCode || "").trim().toUpperCase();
  if (!code) throw new HttpsError("invalid-argument", "Chýba partnerský kód.");
  if (!isAdmin && code !== ownCode) {
    throw new HttpsError("permission-denied", "Podklad si môžete stiahnuť len k vlastnému kódu.");
  }

  const codeSnap = await db.collection("discountCodes").doc(code).get();
  if (!codeSnap.exists) throw new HttpsError("not-found", "Partnerský kód sa nenašiel.");
  const c = codeSnap.data();
  const s = await getSettings();
  const commissionPercent = Number(c.commissionPercent) || 0;
  const holdMs = (Number(s.affiliateHoldDays) || 0) * 24 * 60 * 60 * 1000;
  const now = Date.now();

  const from = String((request.data && request.data.from) || "").slice(0, 10);
  const to = String((request.data && request.data.to) || "").slice(0, 10);
  const fromMs = from ? new Date(from + "T00:00:00").getTime() : 0;
  const toMs = to ? new Date(to + "T23:59:59").getTime() : now;

  const ordersSnap = await db.collection("orders")
    .where("couponApplied", "==", code).where("status", "==", "code_sent").get();
  const rows = ordersSnap.docs.map((doc) => doc.data())
    .filter((o) => o.paidAt && o.paidAt.toMillis() >= fromMs && o.paidAt.toMillis() <= toMs)
    .filter((o) => (now - o.paidAt.toMillis()) >= holdMs) // len schválené
    .sort((a, b) => a.paidAt.toMillis() - b.paidAt.toMillis());

  const total = Math.round(rows.reduce((sum, o) => sum + (Number(o.amount) || 0) * (commissionPercent / 100), 0) * 100) / 100;
  const pd = c.payoutDetails || {};

  const buffer = await pdfToBuffer((doc) => {
    const INK = "#1f3a3d", MUTED = "#5c5749", BORDER = "#ddd5c2";
    const LEFT = 56, RIGHT = 539;
    doc.font(FONT_BOLD).fontSize(19).fillColor(INK).text("Podklad k vyplateniu provízie", LEFT, doc.y);
    doc.moveDown(0.3);
    doc.font(FONT_REGULAR).fontSize(9).fillColor(MUTED)
      .text((s.invoiceCompany || "Akadémia digitálneho vzdelávania DigiStart") + " · www.kurzy.digistart.sk", LEFT, doc.y);

    doc.moveDown(1.2);
    let y = doc.y;
    doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED).text("PARTNER", LEFT, y, { characterSpacing: 0.4 });
    doc.font(FONT_REGULAR).fontSize(10).fillColor(INK)
      .text(pd.fullName || c.affiliateName || "—", LEFT, y + 13, { width: 240 });
    let py = y + 28;
    [pd.address, pd.ico ? "IČO: " + pd.ico : null, pd.dic ? "DIČ: " + pd.dic : null, pd.iban ? "IBAN: " + pd.iban : null]
      .filter(Boolean).forEach((line) => { doc.fontSize(9).fillColor(MUTED).text(line, LEFT, py, { width: 240 }); py += 13; });

    doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED).text("OBDOBIE", 320, y, { characterSpacing: 0.4 });
    doc.font(FONT_REGULAR).fontSize(10).fillColor(INK)
      .text((from || "od začiatku") + " – " + (to || new Date().toISOString().slice(0, 10)), 320, y + 13);
    doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED).text("KÓD · PROVÍZIA", 320, y + 34, { characterSpacing: 0.4 });
    doc.font(FONT_REGULAR).fontSize(10).fillColor(INK).text(code + " · " + commissionPercent + " %", 320, y + 47);

    doc.y = Math.max(py, y + 70) + 18;
    const tTop = doc.y;
    doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED);
    doc.text("DÁTUM", LEFT, tTop, { characterSpacing: 0.4 });
    doc.text("KURZ", LEFT + 80, tTop, { characterSpacing: 0.4 });
    doc.text("SUMA", 390, tTop, { width: 70, align: "right", characterSpacing: 0.4 });
    doc.text("PROVÍZIA", RIGHT - 70, tTop, { width: 70, align: "right", characterSpacing: 0.4 });
    doc.moveTo(LEFT, tTop + 15).lineTo(RIGHT, tTop + 15).strokeColor(BORDER).stroke();

    let ry = tTop + 22;
    doc.font(FONT_REGULAR).fontSize(9).fillColor(INK);
    rows.forEach((o) => {
      if (ry > 720) return;
      const amount = Number(o.amount) || 0;
      doc.text(new Date(o.paidAt.toMillis()).toLocaleDateString("sk-SK"), LEFT, ry);
      doc.text(String(o.workshopTitleSnapshot || o.workshopId || ""), LEFT + 80, ry, { width: 300 });
      doc.text(amount.toFixed(2) + " €", 390, ry, { width: 70, align: "right" });
      doc.text((amount * (commissionPercent / 100)).toFixed(2) + " €", RIGHT - 70, ry, { width: 70, align: "right" });
      ry += 16;
    });
    doc.moveTo(LEFT, ry + 4).lineTo(RIGHT, ry + 4).strokeColor(BORDER).stroke();
    doc.font(FONT_BOLD).fontSize(14).fillColor(INK)
      .text("Na vyplatenie: " + total.toFixed(2) + " €", LEFT, ry + 16, { width: RIGHT - LEFT, align: "right" });
    doc.font(FONT_REGULAR).fontSize(8).fillColor(MUTED)
      .text("Zahrnuté sú len objednávky po uplynutí ochrannej lehoty " + (Number(s.affiliateHoldDays) || 0) + " dní od zaplatenia.",
        LEFT, ry + 40, { width: RIGHT - LEFT });
  });

  return {
    filename: "provizia-" + code + "-" + (to || new Date().toISOString().slice(0, 10)) + ".pdf",
    total,
    orderCount: rows.length,
    base64: buffer.toString("base64"),
  };
});

/**
 * Zaznamená kliknutie na partnerský odkaz. Volá sa z verejnej stránky, preto
 * je bez prihlásenia — ukladá len počítadlo na deň a kampaň, žiadne osobné
 * údaje ani IP adresu.
 */
exports.recordAffiliateClick = onCall(async (request) => {
  const raw = String((request.data && request.data.code) || "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,24}$/.test(raw)) return { ok: false };
  const campaign = String((request.data && request.data.campaign) || "").trim().slice(0, 40).toLowerCase();
  const codeSnap = await db.collection("discountCodes").doc(raw).get();
  if (!codeSnap.exists || !codeSnap.data().isAffiliate) return { ok: false };
  const day = new Date().toISOString().slice(0, 10);
  const docId = raw + "_" + day + (campaign ? "_" + campaign.replace(/[^a-z0-9-]/g, "") : "");
  await db.collection("affiliateClicks").doc(docId).set({
    code: raw,
    day,
    campaign: campaign || null,
    count: FieldValue.increment(1),
  }, { merge: true });
  return { ok: true };
});

// Uvítací e-mail s prístupovým kódom hneď po zaplatení — ide priamo cez
// vlastný SMTP a editovateľnú šablónu z admin zóny (E-maily). Zámerne
// NEVYHADZUJE chybu pri zlyhaní — kódy
// v accessCodes sú už vytvorené a nechceme kvôli výpadku e-mailu
// vracať celú platnú objednávku medzi neuhradené (rovnaké správanie,
// aké mala pôvodná EmailJS verzia).
async function sendWelcomeSmtpEmail({ to, name, codes, workshopId, messageOverride }) {
  let workshopTitle = workshopId || "";
  if (workshopId) {
    try {
      const workshopSnap = await db.collection("workshops").doc(workshopId).get();
      if (workshopSnap.exists) workshopTitle = workshopSnap.data().title || workshopId;
    } catch (err) {
      console.error("Nepodarilo sa načítať názov workshopu pre uvítací e-mail:", err);
    }
  }

  let customMessage = messageOverride || "";
  if (!messageOverride) {
    try {
      const settings = await getSettings();
      customMessage = settings.emailCustomMessage || "";
    } catch (err) {
      console.error("Nepodarilo sa načítať vlastnú správu pre e-mail:", err);
    }
  }

  const codeList = codes.join(", ");
  let status = "sent";
  let errorMessage = "";
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const template = cfg.welcomeEmailTemplate || DEFAULT_WELCOME_EMAIL_TEMPLATE;
    const html = renderDocumentEmailHtml(template, {
      to_name: name,
      code: codeList,
      workshop_title: workshopTitle,
      custom_message: customMessage,
    });
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Váš prístupový kód — " + workshopTitle,
      html,
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("SMTP odoslanie uvítacieho e-mailu zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, code: codes[0] || null, codes, workshopId, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }
}

// Jednoduché upozornenia a pripomienky (nikdy sa neprihlásil, nedokončil
// kurz, nová správa v chate, rezervácia/potvrdenie konzultácie, denný
// súhrn neuhradených objednávok pre admina) — všetky posielané cez SMTP.
// Zámerne NEVYHADZUJE chybu: tieto e-maily sú vedľajší efekt inej akcie
// (napr. rezervácie termínu), tá nesmie zlyhať len kvôli výpadku SMTP.
/**
 * Pošle pokyny na úhradu bankovým prevodom.
 *
 * Doteraz sa pri vytvorení objednávky neposielalo nič — kto zvolil prevod
 * a zavrel okno, prišiel o IBAN aj variabilný symbol a nemal sa kam vrátiť,
 * hoci mu to formulár sľuboval.
 */
async function sendPaymentInstructionsEmail({ to, name, payerName, workshopTitle, amount, iban, variableSymbol, orderUrl }) {
  let status = "sent";
  let errorMessage = "";
  const row = (label, value, big) =>
    '<tr><td style="padding:8px 0;font-size:15px;color:' + EMAIL_COLORS.muted + ';">' + escapeHtmlServer(label) +
    '</td><td style="padding:8px 0;font-size:' + (big ? "19px" : "16px") + ';font-weight:bold;color:' +
    EMAIL_COLORS.ink + ';text-align:right;">' + escapeHtmlServer(value) + '</td></tr>';

  const body =
    '          <tr>\n' +
    '            <td style="padding:36px 40px 8px;">\n' +
    '              <p style="margin:0 0 16px;font-size:17px;line-height:1.6;color:' + EMAIL_COLORS.ink + ';">Dobrý deň, <strong>' + escapeHtmlServer(name || "") + '</strong>,</p>\n' +
    '              <p style="margin:0 0 20px;font-size:16px;line-height:1.65;color:' + EMAIL_COLORS.ink + ';">ďakujeme za objednávku kurzu <strong>' + escapeHtmlServer(workshopTitle || "") + '</strong>. Nižšie sú údaje na úhradu — kurz vám sprístupníme hneď, ako platba príde na účet.</p>\n' +
    '              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:' + EMAIL_COLORS.paper2 + ';border-radius:12px;padding:6px 18px;">\n' +
    row("Suma", amount + " €", true) +
    row("IBAN", iban) +
    row("Variabilný symbol", variableSymbol) +
    // Do poznámky patrí celé meno, nie oslovenie — podľa nej sa platba
    // v bankovom výpise dá priradiť k objednávke, keď si zákazník pomýli
    // variabilný symbol. Na stránke platba-prevodom.html je to rovnako.
    row("Poznámka pre príjemcu", stripDiacritics(payerName || name || "")) +
    '              </table>\n' +
    '              <p style="margin:22px 0 0;font-size:15px;line-height:1.65;color:' + EMAIL_COLORS.ink2 + ';">Variabilný symbol je dôležitý — podľa neho vašu platbu nájdeme a prístupový kód vám odíde automaticky. Prevod medzi bankami trvá zvyčajne do jedného pracovného dňa.</p>\n' +
    (orderUrl
      ? '              <p style="margin:18px 0 0;font-size:15px;line-height:1.65;"><a href="' + orderUrl + '" style="color:' + EMAIL_COLORS.green + ';font-weight:bold;">Znovu si zobraziť platobné údaje na stránke</a></p>\n'
      : "") +
    '            </td>\n' +
    '          </tr>';

  try {
    const { transporter, cfg } = await getSmtpTransporter();
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Pokyny na úhradu — " + (workshopTitle || "kurz DigiStart"),
      html: documentEmailShell(body, EMAIL_COLORS.accent),
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("Odoslanie pokynov na platbu zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "pokyny na platbu", docNumber: variableSymbol || null, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") throw new HttpsError("internal", "E-mail sa nepodarilo odoslať.");
}

/**
 * Zákazník potvrdil, že platí prevodom — pošleme mu údaje e-mailom, aby si
 * ich nemusel nikam prepisovať z obrazovky.
 */
exports.sendPaymentInstructions = onCall(async (request) => {
  const { orderId } = request.data || {};
  if (!orderId || typeof orderId !== "string") {
    throw new HttpsError("invalid-argument", "Chýba číslo objednávky.");
  }
  await enforceRateLimit("sendPaymentInstructions", getRequestIp(request), 10, 30);

  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");
  const order = snap.data();
  if (order.status !== "pending_payment") {
    throw new HttpsError("failed-precondition", "Táto objednávka je už vybavená.");
  }

  const settings = await getSettings();
  // Vypnutý prevod sa týka nových objednávok; kto ho už zvolil, môže si
  // pokyny nechať poslať znova.
  if (settings.transferDisabled === true && order.paymentMethodChosen !== "transfer") {
    throw new HttpsError("failed-precondition", "Platby bankovým prevodom sú dočasne vypnuté. Zaplaťte prosím kartou.");
  }
  const workshop = WORKSHOPS_QUIZ[order.workshopId];

  await sendPaymentInstructionsEmail({
    to: order.email,
    name: order.firstName || order.name,
    payerName: order.name || fullName(order.firstName, order.lastName),
    workshopTitle: workshop ? workshop.title : null,
    amount: order.amount,
    iban: settings.invoiceIban || "",
    variableSymbol: order.variableSymbol || "",
    // pickAllowedOrigin prijme len adresu zo zoznamu povolených — cudziu
    // stránku do e-mailu podstrčiť nemožno.
    orderUrl: pickAllowedOrigin(request.data && request.data.returnOrigin) + "/platba-prevodom.html?o=" + orderId,
  });

  await orderRef.update({
    paymentMethodChosen: "transfer",
    paymentInstructionsSentAt: FieldValue.serverTimestamp(),
  });
  await logOrderEvent(orderId, "Pokyny na platbu odoslané e-mailom", "systém");

  return { sent: true, emailMasked: maskEmail(order.email || "") };
});

async function sendNotificationSmtpEmail({ to, name, subject, message }) {
  let status = "sent";
  let errorMessage = "";
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const template = cfg.notificationEmailTemplate || DEFAULT_NOTIFICATION_EMAIL_TEMPLATE;
    const html = renderDocumentEmailHtml(template, { to_name: name || "", message: message || "" });
    await transporter.sendMail(buildMailOptions(cfg, { to, subject, html }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("SMTP odoslanie upozornenia zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "upozornenie", docNumber: null, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }
}

/**
 * Prejde aktívne prístupové kódy a pošle e-mailové pripomienky:
 * 1) tým, čo majú platný kód, ale nikdy sa neprihlásili,
 * 2) tým, čo sa prihlásili, ale nedokončili kurz (neprešli kvízom),
 * a administrátorovi pošle denný súhrn neuhradených objednávok.
 * Každej pripomienke sa pošle len JEDEN e-mail (značka *ReminderSentAt
 * na accessCodes dokumente zabráni opakovanému odosielaniu).
 */
async function runReminderSweep() {
  const settings = await getSettings();
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const result = { neverLoggedSent: 0, unfinishedSent: 0, staleDigestSent: false, staleCount: 0 };

  if (settings.remindNeverLoggedEnabled || settings.remindUnfinishedEnabled) {
    const codesSnap = await db.collection("accessCodes").where("active", "==", true).get();

    for (const doc of codesSnap.docs) {
      if (result.neverLoggedSent + result.unfinishedSent >= MAX_REMINDERS_PER_RUN) break;
      const c = doc.data();
      if (!c.createdAt) continue;
      const age = now - c.createdAt.toDate().getTime();

      const sessionsSnap = await db.collection("sessions").where("codeId", "==", doc.id).limit(1).get();
      const hasLoggedIn = !sessionsSnap.empty;

      // 1) Nikdy sa neprihlásil.
      if (settings.remindNeverLoggedEnabled && !hasLoggedIn && !c.neverLoggedReminderSentAt &&
          age >= (settings.remindNeverLoggedDays || 3) * day) {
        const email = await lookupOrderEmail(c.orderId);
        if (email) {
          await sendNotificationSmtpEmail({
            to: email,
            name: c.firstName || c.participantName || "",
            subject: "Pripomienka — váš kurz na vás čaká",
            message: "Všimli sme si, že ste sa zatiaľ neprihlásili do svojho kurzu. Váš prístupový kód je stále platný — stačí ísť na stránku Prihlásenie a zadať meno a kód.\n\nVáš prístupový kód: " + (c.code || doc.id),
          });
          await doc.ref.update({ neverLoggedReminderSentAt: FieldValue.serverTimestamp() });
          result.neverLoggedSent++;
        }
        continue;
      }

      // 2) Prihlásil sa, ale kurz nedokončil.
      if (settings.remindUnfinishedEnabled && hasLoggedIn && !c.unfinishedReminderSentAt &&
          age >= (settings.remindUnfinishedDays || 7) * day) {
        const quizSnap = await db.collection("quizResults").where("codeId", "==", doc.id).get();
        const passed = quizSnap.docs.some((q) => q.data().passed === true);
        if (!passed) {
          const email = await lookupOrderEmail(c.orderId);
          if (email) {
            await sendNotificationSmtpEmail({
              to: email,
              name: c.firstName || c.participantName || "",
              subject: "Pripomienka — dokončite svoj kurz",
              // Pozor na sľuby: pripomienka chodí každému, kto zatiaľ neurobil
              // kvíz — aj tomu, kto je len na tretej obrazovke. Veta "zostáva
              // vám už len kvíz" by pre neho nebola pravdivá.
              message: "Váš kurz na vás stále čaká. Prihláste sa rovnakým kódom a pokračujte presne tam, kde ste skončili — na konci vás čaká záverečný kvíz a certifikát.\n\nVáš prístupový kód: " + (c.code || doc.id),
            });
            await doc.ref.update({ unfinishedReminderSentAt: FieldValue.serverTimestamp() });
            result.unfinishedSent++;
          }
        }
      }
    }
  }

  if (settings.staleOrderEmailEnabled && settings.notifyEmail) {
    const staleDays = settings.staleOrderDays || 3;
    const ordersSnap = await db.collection("orders").where("status", "==", "pending_payment").get();
    const stale = ordersSnap.docs
      .map((d) => d.data())
      .filter((o) => o.createdAt && (now - o.createdAt.toDate().getTime()) > staleDays * day);

    if (stale.length > 0) {
      const lines = stale.map((o) =>
        "- " + (o.name || "") + " (" + o.email + "), VS " + (o.variableSymbol || "—") + ", " + (o.amount || 0) + " €"
      );
      await sendNotificationSmtpEmail({
        to: settings.notifyEmail,
        name: "Admin",
        subject: "Neuhradené objednávky — denný prehľad",
        message: "Máte " + stale.length + " neuhradených objednávok starších ako " + staleDays + " " + dayWord(staleDays) + ":\n" + lines.join("\n"),
      });
      result.staleDigestSent = true;
      result.staleCount = stale.length;
    }
  }

  return result;
}

async function lookupOrderEmail(orderId) {
  if (!orderId) return null;
  try {
    const orderSnap = await db.collection("orders").doc(orderId).get();
    return orderSnap.exists ? orderSnap.data().email : null;
  } catch (err) {
    console.error("Nepodarilo sa nájsť e-mail k objednávke " + orderId, err);
    return null;
  }
}

/**
 * Denné automatické spustenie pripomienok (08:00 SEČ/SELČ).
 */
exports.dailyReminders = onSchedule(
  { schedule: "every day 08:00", timeZone: "Europe/Bratislava" },
  async () => {
    const result = await runReminderSweep();
    console.log("Denné pripomienky dokončené:", JSON.stringify(result));
  }
);

/**
 * Ručné spustenie tej istej logiky z admin zóny (tlačidlo "Spustiť teraz") —
 * užitočné na okamžité odoslanie aj na overenie, že nastavenia fungujú.
 */
exports.runRemindersNow = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže spustiť pripomienky ručne.");
  }
  return await runReminderSweep();
});

/**
 * Keď návštevník zanechá správu v chate a admin práve nie je online
 * (status "message_left"), pošle e-mailové upozornenie administrátorovi
 * na adresu nastavenú v settings/general.notifyEmail.
 */
exports.notifyOfflineChatMessage = onDocumentCreated(
  { document: "chats/{chatId}" },
  async (event) => {
    const chat = event.data.data();
    if (chat.status !== "message_left") return;

    const settings = await getSettings();
    if (!settings.notifyEmail) return;

    // Tento trigger sa spúšťa automaticky pri zápise do databázy (nie cez
    // tlačidlo), takže naň nepôsobí bežný limit podľa IP adresy — chráni
    // ho preto aspoň spoločný, celkový strop, nech sa nedá zahltiť váš
    // e-mailový účet ani administrátorská schránka.
    try {
      await enforceRateLimit("notifyOfflineChatMessage", "global", 20, 60);
    } catch (err) {
      console.error("notifyOfflineChatMessage: prekročený limit notifikácií, e-mail sa neposiela.");
      return;
    }

    let firstMessage = "";
    try {
      const msgsSnap = await db.collection("chats").doc(event.params.chatId).collection("messages").orderBy("createdAt", "asc").limit(1).get();
      if (!msgsSnap.empty) firstMessage = msgsSnap.docs[0].data().text || "";
    } catch (err) {
      console.error("Nepodarilo sa načítať prvú správu chatu:", err);
    }

    await sendNotificationSmtpEmail({
      to: settings.notifyEmail,
      name: "Admin",
      subject: "Nová správa v chate",
      message:
        "Nová správa v chate od " + chat.visitorName + (chat.visitorEmail ? " (" + chat.visitorEmail + ")" : "") +
        ", stránka: " + (chat.page || "—") + ".\n\nSpráva: " + firstMessage +
        "\n\nOdpovedať môžete priamo v admin zóne v sekcii Chat.",
    });
  }
);

/**
 * Vráti voľné termíny pre daný dátum a dĺžku konzultácie (30/60 min).
 * Neprezrádza mená ani e-maily iných záujemcov — len obsadené časy.
 */
exports.getConsultationAvailability = onCall(async (request) => {
  const { date, duration } = request.data || {};
  const durationMin = Number(duration);
  if (!date || ![30, 60].includes(durationMin)) {
    throw new HttpsError("invalid-argument", "Zadaj dátum a dĺžku konzultácie (30 alebo 60 minút).");
  }

  const settings = await getConsultationSettings();
  if (!settings.enabled) return { slots: [], price: 0, enabled: false };

  const bookingsSnap = await db.collection("consultationBookings").where("date", "==", date).get();
  const existing = bookingsSnap.docs.map((d) => d.data()).filter((b) => b.status !== "cancelled");

  const slots = computeFreeSlots(date, durationMin, settings.availability, existing);
  return { slots, price: durationMin === 30 ? settings.price30 : settings.price60, enabled: true };
});

/**
 * Vytvorí rezerváciu konzultácie (stav "pending_payment", platba
 * bankovým prevodom rovnako ako pri workshopoch). Pred zápisom znova
 * overí, že si termín medzičasom neobsadil niekto iný.
 */
exports.bookConsultation = onCall(async (request) => {
  const { name, email, duration, mode, date, startTime } = request.data || {};
  const durationMin = Number(duration);
  if (!name || !email || !date || !startTime || ![30, 60].includes(durationMin) || !["video", "audio"].includes(mode)) {
    throw new HttpsError("invalid-argument", "Chýbajú alebo sú neplatné údaje objednávky.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
    throw new HttpsError("invalid-argument", "Zadaná e-mailová adresa nie je platná.");
  }
  // Formát dátumu/času overíme ešte pred akýmkoľvek výpočtom — inak by sa
  // dal poslať nezmyselný reťazec, ktorý by "znečistil" výpočet dostupnosti
  // (napr. neplatný čas by sa uložil ako termín, ktorý sa nedá zrušiť ani
  // s ktorým sa nedá počítať pri hľadaní kolízií pre ostatných záujemcov).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime)) {
    throw new HttpsError("invalid-argument", "Neplatný formát dátumu alebo času.");
  }
  const requestedDate = new Date(date + "T00:00:00");
  if (Number.isNaN(requestedDate.getTime())) {
    throw new HttpsError("invalid-argument", "Neplatný dátum.");
  }
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const maxFuture = new Date(); maxFuture.setDate(maxFuture.getDate() + 180);
  if (requestedDate < todayStart || requestedDate > maxFuture) {
    throw new HttpsError("invalid-argument", "Zvolený dátum je mimo rozsahu, v ktorom je možné konzultáciu rezervovať.");
  }
  await enforceRateLimit("bookConsultation", getRequestIp(request), 5, 60);

  const settings = await getConsultationSettings();
  if (!settings.enabled) throw new HttpsError("failed-precondition", "Konzultácie momentálne nie sú dostupné.");

  const endTime = minutesToTime(timeToMinutes(startTime) + durationMin);

  const bookingsSnap = await db.collection("consultationBookings").where("date", "==", date).get();
  const existing = bookingsSnap.docs.map((d) => d.data()).filter((b) => b.status !== "cancelled");

  // Termín musí byť skutočne jedným z voľných termínov vypočítaných z
  // nakonfigurovanej týždennej dostupnosti — nielen "nekoliduje s niečím
  // existujúcim", ale aj "je vôbec v čase, kedy niekto konzultácie ponúka".
  const freeSlots = computeFreeSlots(date, durationMin, settings.availability, existing);
  if (!freeSlots.some((s) => s.start === startTime && s.end === endTime)) {
    throw new HttpsError("already-exists", "Tento termín je už, žiaľ, obsadený alebo nie je k dispozícii. Vyberte prosím iný.");
  }

  const amount = durationMin === 30 ? settings.price30 : settings.price60;
  const bookingRef = db.collection("consultationBookings").doc();
  const variableSymbol = bookingRef.id.replace(/\D/g, "").slice(0, 10) || String(Date.now()).slice(-10);

  await bookingRef.set({
    name, email, duration: durationMin, mode, date, startTime, endTime,
    amount, variableSymbol, status: "pending_payment",
    createdAt: FieldValue.serverTimestamp(),
  });

  // Bez čísla účtu nemal zákazník kam poslať peniaze — e-mail mu dovtedy
  // hovoril "uhraďte prevodom" a IBAN bol len na stránke, ktorú už zavrel.
  const generalSettings = await getSettings();
  const consultIban = generalSettings.invoiceIban || "";
  await sendNotificationSmtpEmail({
    to: email,
    name,
    subject: "Rezervácia konzultácie prijatá",
    message:
      "Rezervovali ste konzultáciu (" + durationMin + " min, " + (mode === "video" ? "video" : "telefonicky") + ") na " + formatSkDate(date) + " o " + startTime + ".\n\n" +
      "Údaje na úhradu:\n" +
      "Suma: " + amount + " €\n" +
      (consultIban ? "IBAN: " + consultIban + "\n" : "") +
      "Variabilný symbol: " + variableSymbol + "\n" +
      "Poznámka pre príjemcu: " + stripDiacritics(name) + "\n\n" +
      "Termín potvrdíme hneď, ako platba príde na účet.",
  });

  return { bookingId: bookingRef.id, variableSymbol, amount, date, startTime, endTime };
});

/**
 * Potvrdí prijatie platby za konzultáciu (admin) a pošle účastníkovi
 * potvrdenie s odkazom na video/audio hovor.
 */
exports.markConsultationPaid = onCall(async (request) => {
  try {
    if (request.auth?.token?.admin !== true) {
      throw new HttpsError("permission-denied", "Len administrátor môže potvrdiť platbu.");
    }
    const { bookingId } = request.data || {};
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "Chýba identifikátor rezervácie.");
    }
    const ref = db.collection("consultationBookings").doc(bookingId);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "Rezervácia neexistuje.");
    const b = snap.data();
    if (b.status !== "pending_payment") {
      throw new HttpsError("failed-precondition", "Táto rezervácia už bola spracovaná.");
    }

    await ref.update({ status: "confirmed", confirmedAt: FieldValue.serverTimestamp() });

    const settings = await getConsultationSettings();
    try {
      await sendNotificationSmtpEmail({
        to: b.email,
        name: b.name,
        subject: "Konzultácia potvrdená",
        message:
          "Vaša konzultácia (" + b.duration + " min, " + (b.mode === "video" ? "video" : "telefonicky") + ") je potvrdená na " + formatSkDate(b.date) + " o " + b.startTime + "." +
          (settings.meetingLink ? " Odkaz na hovor: " + settings.meetingLink : " V dohodnutom čase vás lektor bude kontaktovať priamo."),
      });
    } catch (emailErr) {
      // Platba je potvrdená aj keby zlyhalo odoslanie e-mailu — nechceme to celé zablokovať.
      console.error("markConsultationPaid: odoslanie potvrdzujúceho e-mailu zlyhalo", emailErr && emailErr.stack ? emailErr.stack : emailErr);
    }

    return { ok: true };
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    console.error("markConsultationPaid zlyhalo:", err && err.stack ? err.stack : err);
    throw new HttpsError("internal", "Nastala neočakávaná chyba. Skúste to prosím znova.");
  }
});

/**
 * Zrušenie rezervácie konzultácie administrátorom (napr. na žiadosť
 * účastníka), aby sa termín znova uvoľnil pre iných záujemcov.
 */
exports.cancelConsultation = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže zrušiť rezerváciu.");
  }
  const { bookingId } = request.data || {};
  await db.collection("consultationBookings").doc(bookingId).update({
    status: "cancelled", cancelledAt: FieldValue.serverTimestamp(),
  });
  return { ok: true };
});

async function deleteInChunks(refs) {
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
}

/**
 * Natrvalo vymaže registráciu (objednávku) a všetko s ňou súvisiace —
 * prístupový kód (kódy pri skupinovej objednávke), relácie, výsledky
 * kvízu a postup kurzu. Nevratná operácia, preto len pre administrátora
 * (klient navyše vyžaduje opätovné zadanie hesla pred zavolaním).
 */
exports.deleteRegistrations = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže mazať registrácie.");
  }
  const { orderIds } = request.data || {};
  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    throw new HttpsError("invalid-argument", "Chýba zoznam registrácií na vymazanie.");
  }
  const ids = orderIds.filter((id) => typeof id === "string" && id).slice(0, 100);

  let deletedOrders = 0, deletedCodes = 0;
  for (const orderId of ids) {
    try {
      const orderSnap = await db.collection("orders").doc(orderId).get();
      if (!orderSnap.exists) continue;
      const orderData = orderSnap.data();

      const codesSnap = await db.collection("accessCodes").where("orderId", "==", orderId).get();
      const archivedCodes = codesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

      await db.collection("deletedRegistrations").doc(orderId).set({
        order: orderData,
        accessCodes: archivedCodes,
        deletedAt: FieldValue.serverTimestamp(),
        deletedBy: request.auth.token.email || request.auth.uid,
      });

      for (const codeDoc of codesSnap.docs) {
        const codeId = codeDoc.id;
        const [sessionsSnap, quizSnap] = await Promise.all([
          db.collection("sessions").where("codeId", "==", codeId).get(),
          db.collection("quizResults").where("codeId", "==", codeId).get(),
        ]);
        const refs = [...sessionsSnap.docs.map((d) => d.ref), ...quizSnap.docs.map((d) => d.ref),
          db.collection("progress").doc(codeId), codeDoc.ref];
        await deleteInChunks(refs);
        deletedCodes++;
      }
      await db.collection("orders").doc(orderId).delete();
      deletedOrders++;
    } catch (err) {
      console.error("Nepodarilo sa vymazať registráciu " + orderId, err);
    }
  }
  return { deletedOrders, deletedCodes };
});

// ---------- Faktúra a potvrdenie o zaplatení (PDF, e-mailom na žiadosť admina) ----------

const FONT_REGULAR = __dirname + "/assets/DejaVuSans.ttf";
const FONT_BOLD = __dirname + "/assets/DejaVuSans-Bold.ttf";

// Denné číslovanie dokumentov v tvare PREFIX + YYYYMMDD + poradie (001, 002, …),
// reštartuje sa samo každý deň, keďže kľúčom počítadla je samotný dátum.
async function nextDocNumber(prefix, counterCollection) {
  const now = new Date();
  const dayKey = now.getFullYear() + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
  const counterRef = db.collection(counterCollection).doc(dayKey);
  const seq = await db.runTransaction(async (tx) => {
    const snap = await tx.get(counterRef);
    const next = (snap.exists ? snap.data().count : 0) + 1;
    tx.set(counterRef, { count: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return next;
  });
  // Storočie v čísle dokladu nič nehovorí a variabilný symbol z neho
  // odvodený má v bankovom styku strop 10 číslic — preto RRMMDD.
  return prefix + dayKey.slice(2) + String(seq).padStart(3, "0");
}

// Číslo faktúry sa pridelí len raz za objednávku a odvtedy sa vždy znova
// použije (aj v náhľade, aj pri faktúre, aj pri z nej odvodenom potvrdení
// o zaplatení číslo UH+...) — nespotrebúva sa nové číslo pri každom otvorení.
async function getOrAssignInvoiceNumber(orderRef, order) {
  if (order.invoiceNumber) return order.invoiceNumber;
  const invoiceNumber = await nextDocNumber("KU", "invoiceCounters");
  await orderRef.update({ invoiceNumber });
  return invoiceNumber;
}

function pdfToBuffer(draw, docOptions) {
  return new Promise((resolve, reject) => {
    const doc = new (lazyPdfkit())(docOptions || { size: "A4", margin: 56 });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.font(FONT_REGULAR);
    try {
      draw(doc);
    } catch (err) {
      reject(err);
      return;
    }
    doc.end();
  });
}

// Vykreslí dva stĺpce (Dodávateľ/Odberateľ) s nezávislým sledovaním y-pozície
// pre každý stĺpec — stĺpce môžu mať rôzny počet riadkov (napr. keď firma nemá
// vyplnené IČ DPH), takže sa nesmie použiť jeden zdieľaný "kurzor" naprieč nimi.
function drawSupplierBuyerColumns(doc, { s, order, colY }) {
  const leftX = 56, rightX = 320, lineH = 15;

  let ly = colY;
  doc.font(FONT_BOLD).fontSize(11).text("Dodávateľ", leftX, ly);
  ly += lineH + 3;
  doc.font(FONT_REGULAR).fontSize(10);
  const supplierLines = [
    s.invoiceCompany || "Akadémia digitálneho vzdelávania DigiStart",
    s.invoiceAddress || null,
    s.invoiceIco ? "IČO: " + s.invoiceIco : null,
    s.invoiceDic ? "DIČ: " + s.invoiceDic : null,
    s.invoiceIcDph ? "IČ DPH: " + s.invoiceIcDph : "Nie sme platcami DPH.",
    s.invoiceIban ? "IBAN: " + s.invoiceIban : null,
    s.invoiceEmail ? "E-mail: " + s.invoiceEmail : null,
    s.invoiceWeb ? "Web: " + s.invoiceWeb : null,
    s.invoicePhone ? "Tel.: " + s.invoicePhone : null,
  ].filter(Boolean);
  supplierLines.forEach((line) => {
    doc.text(line, leftX, ly, { width: 240 });
    ly += lineH;
  });

  let ry = colY;
  doc.font(FONT_BOLD).fontSize(11).text("Odberateľ", rightX, ry);
  ry += lineH + 3;
  doc.font(FONT_REGULAR).fontSize(10);
  const buyerLines = [order.name || "—", order.email || "—"];
  buyerLines.forEach((line) => {
    doc.text(line, rightX, ry, { width: 220 });
    ry += lineH;
  });

  doc.x = leftX;
  doc.y = Math.max(ly, ry) + 14;
}

// Faktúra — rozloženie podľa schváleného vzoru: kompaktný riadok s
// údajmi o dodávateľovi hneď pod nadpisom, vľavo orámovaná "platobná
// karta" (splatnosť/variabilný symbol/k úhrade/IBAN — zámerne BEZ QR
// kódu), vpravo odberateľ a dátumy, pod tým tabuľka položiek.
// Nie sme platcami DPH, preto tabuľka nemá stĺpce DPH ani súhrn sadzieb.
function drawInvoicePdf(doc, { s, order, invoiceNumber }) {
  const INK = "#1f3a3d", MUTED = "#5c5749", BORDER = "#ddd5c2";
  const LEFT = 56, RIGHT = 539, CONTENT_W = RIGHT - LEFT;

  const issueDate = new Date().toLocaleDateString("sk-SK");
  const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toLocaleDateString("sk-SK");
  const workshop = order.workshopTitleSnapshot || order.workshopId;
  const amount = order.amount != null ? order.amount : 0;
  const baseAmount = order.baseAmount != null ? order.baseAmount : amount;
  // Prednosť má symbol uložený pri objednávke — staršie objednávky majú
  // ešte dlhší tvar a na faktúre musí byť presne ten, ktorý dostal zákazník.
  const variabilnySymbol = order.variableSymbol || invoiceNumber.slice(2);

  doc.font(FONT_BOLD).fontSize(20).fillColor(INK).text("Faktúra č. " + invoiceNumber, LEFT, doc.y);
  doc.moveDown(0.3);

  // Kompaktný riadok s dodávateľom (namiesto samostatného stĺpca) —
  // rovnaké údaje, len úspornejšie, nech ostane miesto na platobnú kartu.
  doc.font(FONT_REGULAR).fontSize(9).fillColor(MUTED);
  doc.text(
    [s.invoiceCompany || "Akadémia digitálneho vzdelávania DigiStart", s.invoiceAddress || null].filter(Boolean).join(", "),
    LEFT, doc.y, { width: CONTENT_W }
  );
  doc.text(
    [
      s.invoiceIco ? "IČO: " + s.invoiceIco : null,
      s.invoiceDic ? "DIČ: " + s.invoiceDic : null,
      s.invoiceIcDph ? "IČ DPH: " + s.invoiceIcDph : "Nie sme platcami DPH.",
    ].filter(Boolean).join("   "),
    LEFT, doc.y, { width: CONTENT_W }
  );

  doc.moveDown(1.3);
  const boxTop = doc.y;

  // ---- Vľavo: platobná karta (bez QR kódu) ----
  const cardW = 230, cardPad = 16;
  const paymentRows = [["Splatnosť", dueDate], ["Variabilný symbol", variabilnySymbol], ["K úhrade", amount + " €"]];
  if (s.invoiceIban) paymentRows.push(["IBAN", s.invoiceIban]);

  let cy = boxTop + cardPad;
  paymentRows.forEach(([label, value], i) => {
    doc.font(FONT_REGULAR).fontSize(8).fillColor(MUTED).text(label.toUpperCase(), LEFT + cardPad, cy, { characterSpacing: 0.4 });
    cy += 11;
    doc.font(FONT_BOLD).fontSize(i === 2 ? 15 : 11).fillColor(INK).text(value, LEFT + cardPad, cy, { width: cardW - cardPad * 2 });
    // IBAN je jediná hodnota, ktorá sa pri tejto šírke karty spoľahlivo
    // zalomí na dva riadky — vyhradiť jej vždy dvojriadkový priestor.
    cy += i === 2 ? 21 : (label === "IBAN" ? 30 : 17);
  });
  const cardH = cy - boxTop + (cardPad - 6);
  doc.roundedRect(LEFT, boxTop, cardW, cardH, 8).lineWidth(1).strokeColor(BORDER).stroke();

  // ---- Vpravo: odberateľ + dátumy ----
  const rightX = LEFT + cardW + 26;
  const rightW = RIGHT - rightX;
  let ry = boxTop;
  doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED).text("ODBERATEĽ", rightX, ry, { characterSpacing: 0.4 });
  ry += 13;
  doc.font(FONT_REGULAR).fontSize(10).fillColor(INK);
  [order.name || "—", order.email || "—"].forEach((line) => {
    doc.text(line, rightX, ry, { width: rightW });
    ry += 15;
  });
  ry += 12;
  doc.font(FONT_REGULAR).fontSize(9).fillColor(MUTED);
  doc.text("Dátum vystavenia: " + issueDate, rightX, ry, { width: rightW });
  ry += 14;
  doc.text("Dátum dodania: " + issueDate, rightX, ry, { width: rightW });
  ry += 14;

  doc.x = LEFT;
  doc.y = Math.max(boxTop + cardH, ry) + 26;

  // ---- Tabuľka položiek (bez DPH — nie sme platcami DPH) ----
  const tableTop = doc.y;
  const colQty = 390, colPrice = 455, colTotal = RIGHT - 55;
  doc.font(FONT_BOLD).fontSize(8).fillColor(MUTED);
  doc.text("POLOŽKA", LEFT, tableTop, { characterSpacing: 0.4 });
  doc.text("MNOŽSTVO", colQty, tableTop, { width: 70, align: "right", characterSpacing: 0.4 });
  doc.text("SPOLU", colTotal, tableTop, { width: 55, align: "right", characterSpacing: 0.4 });
  doc.moveTo(LEFT, tableTop + 15).lineTo(RIGHT, tableTop + 15).strokeColor(BORDER).stroke();

  // Riadky faktúry — základná cena a pod ňou prípadné zľavy (skupinová,
  // zľavový kód), nech je z faktúry vidno, ako sa konečná suma vypočítala,
  // nielen výsledná cena po odpočítaní.
  const rows = [];
  const itemLabel = workshop + (order.groupSize > 1 ? " (" + order.groupSize + " účastníci)" : "");
  rows.push({ label: itemLabel, qty: order.groupSize > 1 ? String(order.groupSize) : "1", value: baseAmount + " €" });
  if (order.groupDiscountAmount > 0) {
    rows.push({ label: "Skupinová zľava (" + (order.groupDiscountPercent || 0) + " %)", qty: "", value: "−" + order.groupDiscountAmount + " €" });
  }
  if (order.couponDiscountAmount > 0) {
    rows.push({ label: "Zľavový kód" + (order.couponApplied ? " (" + order.couponApplied + ")" : ""), qty: "", value: "−" + order.couponDiscountAmount + " €" });
  }

  doc.font(FONT_REGULAR).fontSize(10).fillColor(INK);
  let itemY = tableTop + 22;
  rows.forEach((row) => {
    doc.text(row.label, LEFT, itemY, { width: colQty - LEFT - 12 });
    if (row.qty) doc.text(row.qty, colQty, itemY, { width: 70, align: "right" });
    doc.text(row.value, colTotal, itemY, { width: 55, align: "right" });
    itemY += 20;
  });
  doc.moveTo(LEFT, itemY + 4).lineTo(RIGHT, itemY + 4).strokeColor(BORDER).stroke();

  doc.font(FONT_BOLD).fontSize(15).fillColor(INK).text("Spolu: " + amount + " €", colPrice - 65, itemY + 16, { width: RIGHT - (colPrice - 65), align: "right" });
}

const PAYMENT_METHOD_LABELS = { card: "Platobnou kartou", transfer: "Bankovým prevodom", cash: "V hotovosti" };

function drawPozPdf(doc, { s, order, pozNumber, invoiceNumber }) {
  const paidDate = order.paidAt ? order.paidAt.toDate().toLocaleDateString("sk-SK") : "—";
  const workshop = order.workshopTitleSnapshot || order.workshopId;
  const amount = order.amount != null ? order.amount : 0;
  const paymentMethodLabel = PAYMENT_METHOD_LABELS[order.paymentMethod] || "—";

  doc.font(FONT_BOLD).fontSize(20).text("Potvrdenie o zaplatení č. " + pozNumber);
  doc.font(FONT_REGULAR).fontSize(10).fillColor("#5c5749")
    .text("K faktúre č. " + invoiceNumber + "    Dátum úhrady: " + paidDate);
  doc.fillColor("#1f3a3d");
  doc.moveDown(1.2);

  drawSupplierBuyerColumns(doc, { s, order, colY: doc.y });
  doc.moveDown(0.6);

  doc.font(FONT_REGULAR).fontSize(11);
  doc.text("Dodávateľ týmto potvrdzuje prijatie platby za:");
  doc.moveDown(0.4);
  doc.font(FONT_BOLD).text(workshop + (order.groupSize > 1 ? " (" + order.groupSize + " účastníci)" : ""));
  doc.font(FONT_REGULAR);
  doc.text("Suma: " + amount + " €");
  doc.text("Spôsob úhrady: " + paymentMethodLabel);
  doc.text("Variabilný symbol: " + (order.variableSymbol || invoiceNumber.slice(2)));

  doc.moveDown(1.2);
  doc.fontSize(10).fillColor("#5c5749").text(
    "Toto potvrdenie slúži ako doklad o prijatí platby za uvedenú objednávku."
  );
}

// ---------------------------------------------------------------------
//  Darčekový poukaz
// ---------------------------------------------------------------------
//  Kreslí sa na grafickú šablónu (assets/poukaz-sablona.png). Výtvarná
//  časť je v obrázku, kód dopĺňa údaje, ktoré sú na každom poukaze iné.
//
//  Šablóna zámerne NEMÁ predtlačené políčka pre meno, odkaz ani kurz —
//  text sedí priamo na papieri. Vyzerá to jemnejšie, ale znamená to, že
//  o zvislý rytmus aj o odstup od ilustrácie sa musí postarať tento kód.
//
//  Celý dopĺňaný text je v Nunito Sans — v tom istom písme, akým je
//  v šablóne vysádzaný spodný riadok ("Poukaz uplatníte na:",
//  "certifikát") aj ostatné popisky. Overené porovnaním tvarov písmen
//  pri rovnakej výške verzálok; Mulish, Lato, Open Sans ani Source Sans
//  nesedeli. Tučné hodnoty v šablóne majú váhu okolo 700.
//
//  Súradnice sú v pixeloch predlohy (1491 × 1055) a prepočítavajú sa na
//  body strany pomerom K.
// ---------------------------------------------------------------------

const VOUCHER_TEMPLATE = __dirname + "/assets/poukaz-sablona.png";
const VOUCHER_LOGO = __dirname + "/assets/logo-digistart-green.png";
const VOUCHER_SRC_W = 1491;

const V_SANS_L = __dirname + "/assets/NunitoSans-300.ttf";
const V_SANS = __dirname + "/assets/NunitoSans-400.ttf";
const V_SANS_SB = __dirname + "/assets/NunitoSans-600.ttf";
const V_SANS_B = __dirname + "/assets/NunitoSans-700.ttf";

const V_INK = "#123f37";
const V_TEAL = "#134a40";
const V_ORANGE = "#c9651c";
const V_MUTED = "#8a8474";
const V_LABEL = "#7c8b86";

// Ilustrácia notebooku a telefónu zaberá pravý horný roh (x od 1109,
// y 139 až 331). Horný blok textu sa jej musí vyhnúť.
const V_ILUSTRACIA_X = 1079;

// QR sa kreslí ako vektor, nie ako vložený obrázok — je ostrejší pri tlači
// a nezávisí od toho, či čítačka PDF zvládne dekódovať PNG vo vnútri.
function vDrawQr(doc, text, x, y, size, color) {
  const qr = lazyQrcode().create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  const data = qr.modules.data;
  const cell = size / n;
  doc.save().fillColor(color);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (data[r * n + c]) doc.rect(x + c * cell, y + r * cell, cell + 0.12, cell + 0.12);
    }
  }
  doc.fill().restore();
}

// Dlhé meno ani dlhý názov kurzu nesmú pretiecť — písmo sa zmenší.
function vFitSize(doc, font, text, maxWidth, size, tracking) {
  doc.font(font);
  let s = size;
  while (s > size * 0.55) {
    doc.fontSize(s);
    if (doc.widthOfString(text, { characterSpacing: tracking || 0 }) <= maxWidth) break;
    s -= size * 0.04;
  }
  return s;
}

function drawGiftVoucherPdf(doc, { s, order, code, codeCreatedAt, validityDays }) {
  const W = doc.page.width;
  const K = W / VOUCHER_SRC_W;
  const px = (v) => v * K;

  doc.image(VOUCHER_TEMPLATE, 0, 0, { width: W, height: doc.page.height });

  // Tvrdé stropy na dĺžku: meno aj odkaz majú na poukaze pevné miesto
  // a pri veľmi dlhom texte by sa písmo zmenšilo do nečitateľna.
  const recipient = (order.giftRecipientName || "").trim().slice(0, 42);
  const message = (order.giftMessage || "").trim().slice(0, 220);
  const workshop = order.workshopTitleSnapshot || order.workshopId || "";
  const subtitle = order.workshopSubtitleSnapshot || "";

  const dni = Number(validityDays) || 0;
  const zaklad = codeCreatedAt instanceof Date ? codeCreatedAt : new Date();
  const platnostDo = dni > 0
    ? new Date(zaklad.getTime() + dni * 24 * 3600 * 1000).toLocaleDateString("sk-SK")
    : null;
  const loginUrl = "https://kurzy.digistart.sk/prihlasenie.html?kod=" + encodeURIComponent(code);

  const X = px(512);                       // ľavý okraj textu, zhodný s poľom kódu
  const SIRKA_HORE = px(V_ILUSTRACIA_X) - X;   // horný blok sa vyhýba ilustrácii
  const SIRKA_DOLE = px(1438) - X;

  // Text sa umiestňuje s baseline "alphabetic", kde zadané y JE účaria.
  const ucaria = (y) => px(y);
  // Pás verzálok na stred poľa (pre polia s pevnou výškou).
  const CAP = 0.71;
  const ucariaVStrede = (yOd, yDo, size) => (px(yOd) + px(yDo)) / 2 + CAP * size / 2;

  function popisok(text, y) {
    const size = px(13);
    doc.font(V_SANS_SB).fontSize(size).fillColor(V_LABEL)
      .text(text, X, ucaria(y), { baseline: "alphabetic", characterSpacing: px(2.6), lineBreak: false });
  }

  /* --- logo --- */
  doc.image(VOUCHER_LOGO, X, px(40), { height: px(58) });

  /* --- komu je poukaz určený --- */
  if (recipient) {
    popisok("PRE", 176);
    const size = vFitSize(doc, V_SANS_B, recipient, SIRKA_HORE, px(41));
    doc.fontSize(size).fillColor(V_INK)
      .text(recipient, X, ucaria(228), { baseline: "alphabetic", lineBreak: false });
  }

  /* --- osobný odkaz darcu --- */
  if (message) {
    const text = "„" + message + "“";
    const vyska = px(58);
    doc.font(V_SANS_L);
    let size = px(19);
    while (size > px(13)) {
      doc.fontSize(size);
      if (doc.heightOfString(text, { width: SIRKA_HORE, lineGap: px(3) }) <= vyska) break;
      size -= px(0.5);
    }
    doc.fontSize(size).fillColor(V_MUTED).text(text, X, px(recipient ? 252 : 200), {
      width: SIRKA_HORE, height: vyska, lineGap: px(3), ellipsis: true,
    });
  }

  /* --- kurz --- */
  popisok("ONLINE KURZ", 374);
  {
    const size = vFitSize(doc, V_SANS_SB, workshop, SIRKA_DOLE, px(35));
    doc.fontSize(size).fillColor(V_TEAL)
      .text(workshop, X, ucaria(432), { baseline: "alphabetic", lineBreak: false });
  }
  if (subtitle) {
    const size = vFitSize(doc, V_SANS, subtitle, SIRKA_DOLE, px(21));
    doc.fontSize(size).fillColor(V_ORANGE)
      .text(subtitle, X, ucaria(478), { baseline: "alphabetic", lineBreak: false });
  }

  /* --- prihlasovací kód (vnútorné pole 545–1190, 600–690) --- */
  {
    const text = String(code).split("").join(" ");
    const track = px(5);
    const size = vFitSize(doc, V_SANS, text, px(600), px(40), track);
    doc.fontSize(size).fillColor(V_INK)
      .text(text, px(545), ucariaVStrede(600, 690, size), {
        baseline: "alphabetic", width: px(645), align: "center", lineBreak: false, characterSpacing: track,
      });
  }

  /* --- QR kód: vedie na prihlásenie aj s predvyplneným kódom --- */
  // Biely štvorec v šablóne je 1242–1387 × 557–692; QR sa doň vystredí.
  {
    const velkost = px(118);
    vDrawQr(doc, loginUrl, px((1242 + 1387) / 2) - velkost / 2, px((557 + 692) / 2) - velkost / 2, velkost, V_INK);
  }

  /* --- dátum platnosti (pole 905–1104, 786–839) --- */
  {
    const text = platnostDo ? "do " + platnostDo : "bez obmedzenia";
    const size = vFitSize(doc, V_SANS_B, text, px(184), px(20));
    doc.fontSize(size).fillColor(V_INK)
      .text(text, px(902), ucariaVStrede(788, 838, size), {
        baseline: "alphabetic", width: px(202), align: "center", lineBreak: false,
      });
  }
}

// Odkaz na dokument posielaný zákazníkovi (faktúra/POZ/poukaz/certifikát)
// zámerne nesmeruje na storage.googleapis.com, ale na vlastnú doménu —
// kryptografický podpis aj 30-dňová platnosť ostávajú úplne nezmenené,
// len ich cestou späť k reálnemu súboru je Cloud Function
// downloadDocument (naviazaná na hosting doménu nižšie), ktorá
// požiadavku 1:1 prepošle na Google Cloud Storage. Ide čisto o vzhľad
// odkazu v e-maile, nie o zmenu zabezpečenia — pozri downloadDocument.
const DOCUMENT_DOWNLOAD_HOST = "https://stiahnut.kurzy.digistart.sk";
// DÔLEŽITÉ: stiahnut.kurzy.digistart.sk ešte nie je pripojená ako vlastná
// doména vo Firebase Hosting (treba to dokončiť v konzole + DNS záznamom
// u registrátora — pozri commit message). Kým to nie je hotové, táto
// doména nikam neukazuje a maskovaný odkaz by bol v e-maile nefunkčný.
// Prepni na true až PO overení, že https://stiahnut.kurzy.digistart.sk/
// naozaj odpovedá (napr. cez curl) — dovtedy zostávajú odkazy priame
// a plne funkčné, presne ako doteraz.
const MASK_DOCUMENT_URLS = false;

function maskDocumentUrl(signedUrl) {
  if (!MASK_DOCUMENT_URLS) return signedUrl;
  try {
    const u = new URL(signedUrl);
    // u.pathname je tvaru /<bucket>/<cesta...> — meno bucketu zákazník
    // v odkaze vidieť nemusí, downloadDocument ho pozná samo.
    const withoutBucket = u.pathname.replace(/^\/[^/]+\//, "/");
    return DOCUMENT_DOWNLOAD_HOST + withoutBucket + u.search;
  } catch (err) {
    return signedUrl; // radšej pôvodný funkčný odkaz než žiadny
  }
}

async function uploadPdfAndGetUrl(buffer, path) {
  const bucket = getStorage().bucket();
  const file = bucket.file(path);
  await file.save(buffer, { contentType: "application/pdf", resumable: false });
  const [url] = await file.getSignedUrl({
    action: "read",
    expires: Date.now() + 30 * 24 * 60 * 60 * 1000, // 30 dní
  });
  return maskDocumentUrl(url);
}

// Prijme presne tú istú cestu a query reťazec, aký getSignedUrl()
// vygeneroval (len bez mena bucketu v ceste — to dopĺňa tu), a
// prepošle ich na storage.googleapis.com. Google Cloud Storage samo
// overí podpis aj expiráciu — táto funkcia iba schová, že súbor
// reálne leží vo Firebase Storage.
exports.downloadDocument = onRequest({ region: "europe-west1" }, async (req, res) => {
  const path = req.path;
  if (!path || path === "/") {
    res.status(404).send("Nenájdené.");
    return;
  }
  const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  const upstreamUrl = "https://storage.googleapis.com/mudro-a-bezpecne-online.firebasestorage.app" + path + qs;
  try {
    const upstream = await fetch(upstreamUrl);
    if (!upstream.ok) {
      res.status(upstream.status === 404 ? 404 : 400)
        .send("Odkaz už nie je platný, alebo dokument neexistuje. Napíšte nám prosím na info@digistart.sk.");
      return;
    }
    res.set("Content-Type", upstream.headers.get("content-type") || "application/pdf");
    const disposition = upstream.headers.get("content-disposition");
    if (disposition) res.set("Content-Disposition", disposition);
    res.set("Cache-Control", "private, max-age=3600");
    res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.error("Nepodarilo sa prepojiť na úložisko dokumentu:", err);
    res.status(502).send("Dokument sa nepodarilo načítať. Skúste to prosím znova.");
  }
});

/* ============================================================
   Vlastné SMTP odosielanie (faktúra, potvrdenie o zaplatení, poukaz,
   uvítací e-mail aj pripomienky/upozornenia — všetky typy e-mailov
   portálu idú priamo z vlastného e-mailu, napr. cez Webnode, žiadny
   z nich už nezávisí od EmailJS ani iných tretích strán)
   ============================================================

   Nastavenia (server, prihlásenie, heslo, šablóna) sa ukladajú do
   Firestore (emailConfig/smtp), ale k tomuto dokumentu sa NEDÁ
   pristupovať priamo z prehliadača — firestore.rules ho vôbec
   nespomínajú (predvolené "deny"), číta a zapisuje ho výhradne Admin
   SDK cez funkcie nižšie. Heslo sa navyše z funkcie getEmailSettings
   nikdy neposiela späť do prehliadača.
*/

// Farebná paleta e-mailov je zámerne tá istá, čo na kurzy.digistart.sk
// (--ink/--green/--accent/--paper z homepage), len samotný akcentový
// pruh pod hlavičkou sa líši podľa typu e-mailu — dve rodiny farieb
// (oranžová = platba/darček, zelená = úspech/priebeh kurzu), nikdy
// úplne iná farba mimo túto paletu.
const EMAIL_LOGO_URL = "https://kurzy.digistart.sk/assets/logo-digistart.png";
const EMAIL_COLORS = {
  ink: "#10322f", ink2: "#33514c", muted: "#626d68",
  green: "#12554a", greenDk: "#0c3f37", greenTint: "#e7f0ea",
  accent: "#c06a1f", accentTx: "#97500f", accentTint: "#f5e4d1",
  paper: "#fdfaf4", paper2: "#f6efe2", line: "#e7dcc9",
};

function documentEmailShell(bodyHtml, accent) {
  accent = accent || EMAIL_COLORS.accent;
  return `<div style="margin:0;padding:0;background-color:${EMAIL_COLORS.paper2};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${EMAIL_COLORS.paper2};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:${EMAIL_COLORS.paper};border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
          <!-- Hlavička je zámerne svetlá: logo je tmavomodré s priehľadným
               pozadím a na tmavozelenom páse takmer zaniklo. -->
          <tr>
            <td style="background-color:#ffffff;padding:28px 32px 22px;text-align:center;">
              <img src="${EMAIL_LOGO_URL}" width="190" alt="DigiStart — Vzdelávacie kurzy" style="display:block;width:190px;max-width:190px;height:auto;margin:0 auto;border:0;">
            </td>
          </tr>
          <tr>
            <td style="background-color:${EMAIL_COLORS.ink};padding:11px 24px;text-align:center;">
              <div style="font-size:13px;color:#cfe3dc;letter-spacing:.02em;">Kurzy, ktoré vám dávajú istotu v online svete</div>
            </td>
          </tr>
          <tr><td style="height:4px;background-color:${accent};line-height:4px;font-size:0;">&nbsp;</td></tr>
${bodyHtml}
          <tr>
            <td style="padding:28px 40px 36px;">
              <p style="margin:0 0 4px;font-size:15px;line-height:1.6;color:${EMAIL_COLORS.ink};">Ak by ste mali akúkoľvek otázku k dokumentu alebo k platbe, pokojne nám napíšte — radi pomôžeme.</p>
              <p style="margin:16px 0 0;font-size:15px;line-height:1.6;color:${EMAIL_COLORS.ink};">S pozdravom,<br><strong>Tím DigiStart kurzy</strong></p>
            </td>
          </tr>
          <tr><td style="height:1px;background-color:${EMAIL_COLORS.line};line-height:1px;font-size:0;">&nbsp;</td></tr>
          <tr>
            <td align="center" style="padding:18px 24px;">
              <p style="margin:0;font-size:12px;color:${EMAIL_COLORS.muted};">Tento e-mail súvisí s vašou objednávkou na www.kurzy.digistart.sk.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</div>`;
}

const DEFAULT_WELCOME_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">ďakujeme, že ste si zakúpili kurz <strong>„{{workshop_title}}“</strong>. Sme radi, že sa k nám pridávate, a veríme, že vám prinesie veľa užitočného.</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;">Nižšie nájdete svoj prístupový kód — budete ho potrebovať pri prihlásení do kurzu.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#e7f0ea;border:2px solid #1e6a53;border-radius:12px;padding:20px;">
                    <div style="font-size:11px;letter-spacing:.15em;color:#33514c;text-transform:uppercase;margin-bottom:8px;">Váš prístupový kód</div>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:bold;letter-spacing:.12em;color:#10322f;">{{code}}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 40px 8px;">
              <p style="margin:0 0 12px;font-size:15px;font-weight:bold;color:#10322f;">Ako začať:</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td width="32" valign="top" style="padding-bottom:10px;"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">1</div></td>
                  <td valign="top" style="padding-bottom:10px;font-size:15px;line-height:1.55;color:#10322f;">Otvorte stránku prihlásenia (tlačidlo nižšie).</td>
                </tr>
                <tr>
                  <td width="32" valign="top" style="padding-bottom:10px;"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">2</div></td>
                  <td valign="top" style="padding-bottom:10px;font-size:15px;line-height:1.55;color:#10322f;">Zadajte svoje meno a kód, ktorý ste dostali vyššie.</td>
                </tr>
                <tr>
                  <td width="32" valign="top"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">3</div></td>
                  <td valign="top" style="font-size:15px;line-height:1.55;color:#10322f;">Kurzom si prejdete vlastným tempom — kedykoľvek sa môžete vrátiť presne tam, kde ste skončili.</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:28px 40px 8px;">
              <a href="https://kurzy.digistart.sk/prihlasenie.html" style="display:inline-block;background-color:#12554a;color:#fdfaf4;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 36px;border-radius:999px;">Prihlásiť sa do kurzu</a>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 40px 0;">
              <p style="margin:0;font-size:15px;line-height:1.6;color:#33514c;">{{custom_message}}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 0;">
              <p style="margin:0;font-size:15px;line-height:1.6;color:#10322f;">Prajeme vám príjemné a bezpečné vzdelávanie.</p>
            </td>
          </tr>`, "#1e6a53");

const DEFAULT_INVOICE_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;">posielame vám <strong>faktúru č. {{doc_number}}</strong> k vašej objednávke kurzu <strong>„{{workshop_title}}“</strong>.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#f5e4d1;border:2px solid #c06a1f;border-radius:12px;padding:24px 20px;">
                    <div style="font-size:11px;letter-spacing:.15em;color:#97500f;text-transform:uppercase;margin-bottom:6px;">{{doc_label}}</div>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:bold;color:#10322f;margin-bottom:16px;">č. {{doc_number}}</div>
                    <a href="{{doc_url}}" style="display:inline-block;background-color:#c06a1f;color:#fdfaf4;text-decoration:none;font-size:15px;font-weight:bold;padding:12px 28px;border-radius:999px;">Stiahnuť PDF</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 40px 0;">
              <p style="margin:0;font-size:15px;line-height:1.6;color:#33514c;">{{extra_line}}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:10px 40px 0;">
              <p style="margin:0;font-size:14px;line-height:1.55;color:#97500f;background-color:#f5e4d1;border-radius:8px;padding:.7rem .9rem;">
                Pri úhrade bankovým prevodom prosím vždy uvádzajte správny variabilný symbol uvedený vyššie —
                bez neho sa nám platba nemusí podariť správne priradiť k vašej objednávke.
              </p>
            </td>
          </tr>`, "#c06a1f");

const DEFAULT_POZ_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;">potvrdzujeme, že sme prijali platbu za kurz <strong>„{{workshop_title}}“</strong>. V prílohe nižšie nájdete oficiálne <strong>potvrdenie o zaplatení č. {{doc_number}}</strong> na stiahnutie.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#e7f0ea;border:2px solid #12554a;border-radius:12px;padding:24px 20px;">
                    <div style="font-size:11px;letter-spacing:.15em;color:#33514c;text-transform:uppercase;margin-bottom:6px;">{{doc_label}}</div>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:bold;color:#10322f;margin-bottom:16px;">č. {{doc_number}}</div>
                    <a href="{{doc_url}}" style="display:inline-block;background-color:#12554a;color:#fdfaf4;text-decoration:none;font-size:15px;font-weight:bold;padding:12px 28px;border-radius:999px;">Stiahnuť PDF</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 40px 0;">
              <p style="margin:0;font-size:15px;line-height:1.6;color:#33514c;">{{extra_line}}</p>
            </td>
          </tr>`, "#12554a");

const DEFAULT_VOUCHER_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;">pripravili sme pre vás <strong>darčekový poukaz</strong> na kurz <strong>„{{workshop_title}}“</strong>.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#f7ead2;border:2px solid #d68a3f;border-radius:12px;padding:24px 20px;">
                    <div style="font-size:11px;letter-spacing:.15em;color:#97500f;text-transform:uppercase;margin-bottom:6px;">Prihlasovací kód</div>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;font-weight:bold;letter-spacing:.12em;color:#10322f;margin-bottom:16px;">{{code}}</div>
                    <a href="{{doc_url}}" style="display:inline-block;background-color:#d68a3f;color:#fdfaf4;text-decoration:none;font-size:15px;font-weight:bold;padding:12px 28px;border-radius:999px;">Stiahnuť poukaz (PDF)</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 40px 0;">
              <p style="margin:0;font-size:15px;line-height:1.6;color:#33514c;">{{extra_line}}</p>
            </td>
          </tr>`, "#d68a3f");

const DEFAULT_CERTIFICATE_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;">gratulujeme k úspešnému absolvovaniu kurzu <strong>„{{workshop_title}}“</strong>! Nižšie nájdete odkaz na stiahnutie vášho certifikátu.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#f5e4d1;border:2px solid #97500f;border-radius:12px;padding:24px 20px;">
                    <a href="{{doc_url}}" style="display:inline-block;background-color:#97500f;color:#fdfaf4;text-decoration:none;font-size:15px;font-weight:bold;padding:12px 28px;border-radius:999px;">Stiahnuť certifikát (PDF)</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`, "#97500f");

// Jednoduchá šablóna pre pripomienky a upozornenia (nikdy sa neprihlásil,
// nedokončil kurz, nová správa v chate, rezervácia konzultácie…) — tieto
// mali doteraz text úplne odlišný od faktúry/POZ/poukazu, preto majú
// vlastnú, jednoduchšiu šablónu bez tlačidla na stiahnutie dokumentu.
const DEFAULT_NOTIFICATION_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 16px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0;font-size:16px;line-height:1.65;color:#10322f;white-space:pre-line;">{{message}}</p>
            </td>
          </tr>`, "#626d68");

async function getSmtpConfig() {
  const snap = await db.collection("emailConfig").doc("smtp").get();
  const data = snap.exists ? snap.data() : {};
  if (!data.host || !data.user || !data.password) {
    throw new HttpsError(
      "failed-precondition",
      "SMTP nie je (úplne) nastavené. Doplňte ho v admin zóne v sekcii E-maily."
    );
  }
  return data;
}

async function getSmtpTransporter() {
  const cfg = await getSmtpConfig();
  const transporter = lazyNodemailer().createTransport({
    host: cfg.host,
    port: cfg.port || 465,
    secure: cfg.secure !== false,
    auth: { user: cfg.user, pass: cfg.password },
  });
  return { transporter, cfg };
}

// Zloží spoločné časti e-mailu (odosielateľ, kópia, adresa na odpoveď)
// na jednom mieste, nech sa nastavenia BCC/Reply-To nemusia opakovať
// v každej funkcii, ktorá cez SMTP niečo posiela.
function buildMailOptions(cfg, { to, subject, html }) {
  const opts = {
    from: (cfg.fromName ? cfg.fromName + " " : "") + "<" + cfg.user + ">",
    to,
    subject,
    html,
  };
  if (cfg.replyTo && String(cfg.replyTo).trim()) opts.replyTo = String(cfg.replyTo).trim();
  if (cfg.bccEnabled && cfg.bccAddress && String(cfg.bccAddress).trim()) opts.bcc = String(cfg.bccAddress).trim();
  return opts;
}

function renderDocumentEmailHtml(template, vars) {
  let html = template;
  for (const [key, value] of Object.entries(vars)) {
    const safe = key === "doc_url" ? String(value || "") : escapeHtmlServer(value || "");
    html = html.split("{{" + key + "}}").join(safe);
  }
  return html;
}

// docType rozhoduje, ktorá zo samostatných šablón sa použije. Ak admin
// ešte neuložil vlastnú verziu pre daný typ, skúsi sa najprv staršie
// spoločné pole documentEmailTemplate (z čias, keď bola šablóna len
// jedna — nech sa prípadná skoršia úprava nestratí), až potom predvolená.
async function sendDocumentSmtpEmail({ to, name, docLabel, docNumber, workshopTitle, url, extraLine, docType }) {
  let status = "sent";
  let errorMessage = "";
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const template = docType === "poz"
      ? (cfg.pozEmailTemplate || cfg.documentEmailTemplate || DEFAULT_POZ_EMAIL_TEMPLATE)
      : (cfg.invoiceEmailTemplate || cfg.documentEmailTemplate || DEFAULT_INVOICE_EMAIL_TEMPLATE);
    const html = renderDocumentEmailHtml(template, {
      to_name: name,
      doc_label: docLabel,
      doc_number: docNumber,
      workshop_title: workshopTitle,
      doc_url: url,
      extra_line: extraLine || "",
    });
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Váš dokument je pripravený — " + docLabel + " č. " + docNumber,
      html,
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("SMTP odoslanie dokumentu zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel, docNumber, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") {
    throw new HttpsError(
      "internal",
      "Odoslanie e-mailu zlyhalo (" + errorMessage + "). Skontrolujte SMTP nastavenia v admin zóne (E-maily)."
    );
  }
}

exports.getEmailSettings = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vidieť nastavenia e-mailu.");
  }
  const snap = await db.collection("emailConfig").doc("smtp").get();
  const data = snap.exists ? snap.data() : {};
  return {
    host: data.host || "",
    port: data.port || 465,
    secure: data.secure !== false,
    user: data.user || "",
    fromName: data.fromName || "",
    passwordSet: !!data.password,
    replyTo: data.replyTo || "",
    bccEnabled: !!data.bccEnabled,
    bccAddress: data.bccAddress || "",
    invoiceEmailTemplate: data.invoiceEmailTemplate || data.documentEmailTemplate || DEFAULT_INVOICE_EMAIL_TEMPLATE,
    pozEmailTemplate: data.pozEmailTemplate || data.documentEmailTemplate || DEFAULT_POZ_EMAIL_TEMPLATE,
    voucherEmailTemplate: data.voucherEmailTemplate || DEFAULT_VOUCHER_EMAIL_TEMPLATE,
    welcomeEmailTemplate: data.welcomeEmailTemplate || DEFAULT_WELCOME_EMAIL_TEMPLATE,
    certificateEmailTemplate: data.certificateEmailTemplate || DEFAULT_CERTIFICATE_EMAIL_TEMPLATE,
  };
});

exports.saveEmailSettings = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže upravovať nastavenia e-mailu.");
  }
  const {
    host, port, secure, user, fromName, password,
    replyTo, bccEnabled, bccAddress,
    invoiceEmailTemplate, pozEmailTemplate, voucherEmailTemplate, welcomeEmailTemplate, certificateEmailTemplate,
  } = request.data || {};
  if (!host || !String(host).trim() || !user || !String(user).trim()) {
    throw new HttpsError("invalid-argument", "Chýba SMTP server alebo prihlasovacia e-mailová adresa.");
  }

  const update = {
    host: String(host).trim(),
    port: Number(port) || 465,
    secure: secure !== false,
    user: String(user).trim(),
    fromName: String(fromName || "").trim(),
    replyTo: String(replyTo || "").trim(),
    bccEnabled: !!bccEnabled,
    bccAddress: String(bccAddress || "").trim(),
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: request.auth.token.email || request.auth.uid,
  };
  // Prázdne pole hesla znamená "nemeniť" — heslo sa nikdy neposiela
  // späť do prehliadača, takže prázdne pole nemôže znamenať náhodné
  // vymazanie uloženého hesla.
  if (typeof password === "string" && password.length > 0) {
    update.password = password;
  }
  // Prázdny (celý vymazaný) reťazec zámerne znamená "obnoviť predvolenú
  // šablónu" — vymaže sa uložená vlastná verzia, nech sa nabudúce znova
  // použije DEFAULT_*_EMAIL_TEMPLATE z kódu. Pole sa nedotkne len vtedy,
  // keď z klienta vôbec neprišlo (typeof !== "string" — napr. hlavný
  // formulár SMTP nastavení tieto polia neposiela).
  function applyTemplateField(fieldName, value) {
    if (typeof value !== "string") return;
    update[fieldName] = value.trim() ? value : FieldValue.delete();
  }
  applyTemplateField("invoiceEmailTemplate", invoiceEmailTemplate);
  applyTemplateField("pozEmailTemplate", pozEmailTemplate);
  applyTemplateField("voucherEmailTemplate", voucherEmailTemplate);
  applyTemplateField("welcomeEmailTemplate", welcomeEmailTemplate);
  applyTemplateField("certificateEmailTemplate", certificateEmailTemplate);

  await db.collection("emailConfig").doc("smtp").set(update, { merge: true });
  return { ok: true };
});

// Testovací e-mail pre KONKRÉTNU šablónu (faktúra/POZ/poukaz) — posiela
// presne to, čo je práve rozpísané v editore, aj keď to ešte nie je
// uložené. Vzorové údaje sa použijú rovnaké ako pri živom náhľade.
const TEMPLATE_TEST_SAMPLES = {
  invoice: {
    to_name: "Mária Nováková", doc_label: "faktúra", doc_number: "FA20260903001",
    workshop_title: "Ako nenaletieť podvodníkom", doc_url: "https://kurzy.digistart.sk/",
    extra_line: "Suma: 39 € · VS: 20260903001",
  },
  poz: {
    to_name: "Mária Nováková", doc_label: "potvrdenie o zaplatení", doc_number: "UH20260903001",
    workshop_title: "Ako nenaletieť podvodníkom", doc_url: "https://kurzy.digistart.sk/",
    extra_line: "Spôsob úhrady: Bankovým prevodom · Dátum úhrady: 3. 9. 2026",
  },
  voucher: {
    to_name: "Peter Kilpa", workshop_title: "Ako nenaletieť podvodníkom", code: "BYVNNN",
    doc_url: "https://kurzy.digistart.sk/",
    extra_line: "Poukaz je pripravený pre: Janka. Váš odkaz na poukaze: „K narodeninám!“",
  },
  welcome: {
    to_name: "Miška", code: "JBLYWM", workshop_title: "Ako nenaletieť podvodníkom",
    custom_message: "",
  },
  certificate: {
    to_name: "Mária Nováková", workshop_title: "Ako nenaletieť podvodníkom",
    doc_url: "https://kurzy.digistart.sk/",
  },
};
const TEMPLATE_TEST_SUBJECTS = {
  invoice: "[TEST] Faktúra",
  poz: "[TEST] Potvrdenie o zaplatení",
  voucher: "[TEST] Darčekový poukaz",
  welcome: "[TEST] Váš prístupový kód",
  certificate: "[TEST] Váš certifikát",
};

exports.sendTestTemplateEmail = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže odosielať testovacie e-maily.");
  }
  const { type, template } = request.data || {};
  if (!TEMPLATE_TEST_SAMPLES[type] || typeof template !== "string" || !template.trim()) {
    throw new HttpsError("invalid-argument", "Chýba typ šablóny alebo jej obsah.");
  }
  const to = request.auth.token.email;
  if (!to) throw new HttpsError("failed-precondition", "Chýba e-mail prihláseného administrátora.");

  const html = renderDocumentEmailHtml(template, TEMPLATE_TEST_SAMPLES[type]);
  let status = "sent";
  let errorMessage = "";
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: TEMPLATE_TEST_SUBJECTS[type],
      html,
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("Testovací e-mail šablóny zlyhal:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "test šablóny — " + (TEMPLATE_TEST_SUBJECTS[type] || type), docNumber: null, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") {
    throw new HttpsError("internal", "Odoslanie zlyhalo: " + errorMessage);
  }
  return { ok: true, to };
});

exports.getEmailStats = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vidieť štatistiky e-mailov.");
  }
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayOfWeek = (startOfDay.getDay() + 6) % 7; // pondelok = začiatok týždňa
  const startOfWeek = new Date(startOfDay);
  startOfWeek.setDate(startOfDay.getDate() - dayOfWeek);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const mailRef = db.collection("mail");
  const [dayCount, weekCount, monthCount] = await Promise.all([
    mailRef.where("createdAt", ">=", startOfDay).count().get(),
    mailRef.where("createdAt", ">=", startOfWeek).count().get(),
    mailRef.where("createdAt", ">=", startOfMonth).count().get(),
  ]);
  return {
    today: dayCount.data().count,
    week: weekCount.data().count,
    month: monthCount.data().count,
  };
});

// Overí, či doména odosielacej adresy má nastavené SPF a DMARC (presné
// TXT záznamy, jednoznačne definované), a skúsi nájsť DKIM na
// niekoľkých bežných selektoroch — presný selektor Webnode nezverejňuje,
// takže pri "nenájdené" to nemusí nutne znamenať chybu, len sa nedal
// uhádnuť názov. Slúži len ako orientačná kontrola pre lepšiu
// doručiteľnosť, nič nemení ani nenastavuje.
exports.checkEmailDns = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže overovať DNS záznamy.");
  }
  const snap = await db.collection("emailConfig").doc("smtp").get();
  const cfgUser = snap.exists ? snap.data().user : null;
  const emailAddr = (request.data && request.data.email) || cfgUser || "";
  const atIdx = String(emailAddr).indexOf("@");
  if (atIdx === -1) {
    throw new HttpsError("failed-precondition", "Najprv nastavte a uložte SMTP prihlasovaciu e-mailovú adresu.");
  }
  const domain = String(emailAddr).slice(atIdx + 1).trim();

  async function lookupTxt(host) {
    try {
      const records = await dns.resolveTxt(host);
      return records.map((r) => r.join(""));
    } catch (err) {
      return [];
    }
  }

  const rootTxt = await lookupTxt(domain);
  const spfRecord = rootTxt.find((r) => r.toLowerCase().startsWith("v=spf1"));

  const dmarcTxt = await lookupTxt("_dmarc." + domain);
  const dmarcRecord = dmarcTxt.find((r) => r.toLowerCase().startsWith("v=dmarc1"));

  const dkimSelectors = ["default", "selector1", "selector2", "webnode", "smtp", "mail", "dkim", "s1"];
  let dkim = null;
  for (const sel of dkimSelectors) {
    const txt = await lookupTxt(sel + "._domainkey." + domain);
    const rec = txt.find((r) => r.toLowerCase().includes("v=dkim1") || r.toLowerCase().includes("p="));
    if (rec) { dkim = { selector: sel, record: rec }; break; }
  }

  return {
    domain,
    spf: { found: !!spfRecord, record: spfRecord || null },
    dmarc: { found: !!dmarcRecord, record: dmarcRecord || null },
    dkim: dkim ? { found: true, selector: dkim.selector, record: dkim.record } : { found: false, selector: null, record: null },
  };
});

exports.sendTestSmtpEmail = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže odosielať testovacie e-maily.");
  }
  const to = request.auth.token.email;
  if (!to) throw new HttpsError("failed-precondition", "Chýba e-mail prihláseného administrátora.");

  const { transporter, cfg } = await getSmtpTransporter();
  let status = "sent";
  let errorMessage = "";
  try {
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Testovací e-mail — SMTP nastavenia fungujú",
      html:
        "<p style='font-family:Arial,sans-serif;font-size:15px;color:#10322f;'>" +
        "Toto je testovací e-mail z admin zóny www.kurzy.digistart.sk (sekcia E-maily).<br>" +
        "Ak ho vidíte, SMTP nastavenia sú funkčné.</p>",
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("Testovací SMTP e-mail zlyhal:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "testovací e-mail", docNumber: null, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") {
    throw new HttpsError("internal", "Odoslanie zlyhalo: " + errorMessage);
  }
  return { ok: true, to };
});

exports.listSentEmails = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vidieť históriu e-mailov.");
  }
  const limit = Math.min(Number(request.data?.limit) || 50, 200);
  const snap = await db.collection("mail").orderBy("createdAt", "desc").limit(limit).get();
  return {
    items: snap.docs.map((d) => {
      const v = d.data();
      return {
        id: d.id,
        to: v.to || null,
        status: v.status || null,
        docLabel: v.docLabel || null,
        docNumber: v.docNumber || null,
        code: v.code || null,
        via: v.via || "emailjs",
        error: v.error || null,
        createdAt: v.createdAt ? v.createdAt.toMillis() : null,
      };
    }),
  };
});

// Náhľad faktúry/POZ pred odoslaním — rovnaký vzhľad, ale s dočasným číslom
// "NÁHĽAD" a bez zápisu do denného počítadla, aby si prezretie nespotrebovalo
// skutočné poradové číslo dokumentu.
// Úprava mena/priezviska/e-mailu registrácie z admin zóny — každá zmena sa
// zaznamená do orderAuditLog (čo sa zmenilo a ktorý admin to urobil).
// Približné využitie Firebase Storage (súčet veľkostí všetkých súborov v
// buckete) — Storage má trvalý free limit 5 GB úložiska (neresetuje sa
// mesačne, na rozdiel od prenosu dát/operácií, ktoré tu nevieme zmerať).
exports.getStorageUsage = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vidieť využitie úložiska.");
  }
  const [files] = await getStorage().bucket().getFiles();
  const totalBytes = files.reduce((sum, f) => sum + Number(f.metadata.size || 0), 0);
  return { totalBytes, fileCount: files.length };
});

/**
 * Záloha databázy a nahratých súborov (prezentácie, brožúrky, podpisy) —
 * stiahnuteľná ako jeden .zip súbor. Databázové kolekcie sa ukladajú ako
 * čitateľné JSON súbory, nahraté súbory sa kopírujú do zálohy tak, ako sú.
 */
const BACKUP_COLLECTIONS = [
  "orders", "accessCodes", "discountCodes", "workshops", "settings",
  "testimonials", "consultationBookings", "orderAuditLog", "activityLog",
  "deletedRegistrations", "courseContent",
];

function serializeForBackup(value) {
  if (value == null) return value;
  if (typeof value.toDate === "function") return value.toDate().toISOString(); // Firestore Timestamp
  if (Array.isArray(value)) return value.map(serializeForBackup);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = serializeForBackup(v);
    return out;
  }
  return value;
}

async function generateBackupZip(auto) {
  // Zip sa strieda priamo do Storage (nie do pamäte naraz) — pri väčšom
  // objeme nahratých súborov/dát by inak hrozilo vyčerpanie pamäte alebo
  // timeout skôr, než sa záloha stihne zapísať.
  const bucket = getStorage().bucket();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const storagePath = "backups/" + timestamp + ".zip";
  const storageFile = bucket.file(storagePath);

  const archive = lazyArchiver()("zip", { zlib: { level: 9 } });
  let sizeBytes = 0;
  archive.on("data", (chunk) => { sizeBytes += chunk.length; });

  const writeStream = storageFile.createWriteStream({ contentType: "application/zip", resumable: false });
  const done = new Promise((resolve, reject) => {
    writeStream.on("finish", resolve);
    writeStream.on("error", reject);
    archive.on("error", reject);
  });
  archive.pipe(writeStream);

  for (const name of BACKUP_COLLECTIONS) {
    const snap = await db.collection(name).get();
    const docs = {};
    snap.forEach((d) => { docs[d.id] = serializeForBackup(d.data()); });
    archive.append(JSON.stringify(docs, null, 2), { name: "database/" + name + ".json" });
  }

  const [files] = await bucket.getFiles();
  for (const file of files) {
    if (file.name.startsWith("backups/")) continue; // predošlé zálohy do seba nezabaľujeme
    archive.append(file.createReadStream(), { name: "files/" + file.name });
  }

  await archive.finalize();
  await done;

  const backupRef = await db.collection("backups").add({
    createdAt: FieldValue.serverTimestamp(),
    sizeBytes,
    storagePath,
    auto: !!auto,
  });

  return { backupId: backupRef.id, sizeBytes };
}

exports.runBackupNow = onCall({ timeoutSeconds: 300, memory: "512MiB" }, async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže spustiť zálohu.");
  }
  const result = await generateBackupZip(false);
  return result;
});

// Spúšťa ju denná úloha cleanupVisits (jedna úloha v Cloud Scheduleri
// namiesto dvoch — štvrtá úloha by už bola spoplatnená).
async function runScheduledBackup() {
  const settingsSnap = await db.collection("settings").doc("general").get();
  const frequencyDays = Number(settingsSnap.exists ? settingsSnap.data().backupFrequencyDays : 0) || 0;
  if (frequencyDays <= 0) return; // automatická záloha je vypnutá

  const lastAutoSnap = await db.collection("backups").where("auto", "==", true).orderBy("createdAt", "desc").limit(1).get();
  if (!lastAutoSnap.empty) {
    const last = lastAutoSnap.docs[0].data();
    const lastDate = last.createdAt ? last.createdAt.toDate() : null;
    if (lastDate && Date.now() - lastDate.getTime() < frequencyDays * 24 * 60 * 60 * 1000) return;
  }
  await generateBackupZip(true);
}

exports.getBackupDownloadUrl = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže sťahovať zálohy.");
  }
  const { backupId } = request.data || {};
  const snap = await db.collection("backups").doc(backupId || "").get();
  if (!snap.exists) throw new HttpsError("not-found", "Záloha sa nenašla.");
  const [url] = await getStorage().bucket().file(snap.data().storagePath).getSignedUrl({
    action: "read",
    expires: Date.now() + 60 * 60 * 1000, // 1 hodina
  });
  return { url };
});

exports.deleteBackup = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže mazať zálohy.");
  }
  const { backupId } = request.data || {};
  const ref = db.collection("backups").doc(backupId || "");
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Záloha sa nenašla.");
  await getStorage().bucket().file(snap.data().storagePath).delete({ ignoreNotFound: true });
  await ref.delete();
  return { ok: true };
});

exports.updateOrderContact = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže upravovať údaje registrácie.");
  }
  const { orderId, firstName, lastName, email } = request.data || {};
  if (!orderId || !firstName || !email) {
    throw new HttpsError("invalid-argument", "Chýba meno alebo e-mail.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");
  const before = orderSnap.data();

  const cleanFirstName = String(firstName).trim();
  const cleanLastName = String(lastName || "").trim();
  const cleanEmail = String(email).trim();
  const newName = fullName(cleanFirstName, cleanLastName);

  const changes = {};
  if ((before.firstName || "") !== cleanFirstName) changes.firstName = { from: before.firstName || null, to: cleanFirstName };
  if ((before.lastName || "") !== cleanLastName) changes.lastName = { from: before.lastName || null, to: cleanLastName };
  if ((before.email || "") !== cleanEmail) changes.email = { from: before.email || null, to: cleanEmail };

  if (Object.keys(changes).length === 0) {
    return { changed: false };
  }

  await orderRef.update({ firstName: cleanFirstName, lastName: cleanLastName, email: cleanEmail, name: newName });

  const codesSnap = await db.collection("accessCodes").where("orderId", "==", orderId).get();
  await Promise.all(codesSnap.docs.map((codeDoc) =>
    codeDoc.ref.update({ firstName: cleanFirstName, lastName: cleanLastName, participantName: newName })
  ));

  await db.collection("orderAuditLog").add({
    orderId,
    changes,
    editedBy: request.auth.token.email || request.auth.uid,
    editedAt: FieldValue.serverTimestamp(),
  });

  return { changed: true };
});

exports.previewDocumentPdf = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže zobraziť náhľad dokumentu.");
  }
  const { orderId, docType, codeId } = request.data || {};
  if (!orderId || !["invoice", "poz", "voucher"].includes(docType)) {
    throw new HttpsError("invalid-argument", "Chýba orderId alebo neplatný docType.");
  }
  if (docType === "voucher" && !codeId) {
    throw new HttpsError("invalid-argument", "Chýba prístupový kód poukazu.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");
  const order = orderSnap.data();

  const settingsSnap = await db.collection("settings").doc("general").get();
  const s = settingsSnap.exists ? settingsSnap.data() : {};

  const workshopSnap = await db.collection("workshops").doc(order.workshopId).get();
  order.workshopTitleSnapshot = workshopSnap.exists ? (workshopSnap.data().title || order.workshopId) : order.workshopId;
  order.workshopSubtitleSnapshot = workshopSnap.exists ? (workshopSnap.data().subtitle || "") : "";

  if (docType === "voucher") {
    // Platnosť sa počíta od vzniku prístupového kódu a podľa nastavenia
    // v admin zóne — na poukaze tak nikdy nemôže byť neaktuálny údaj.
    const codeSnap = await db.collection("accessCodes").doc(codeId).get();
    const codeCreatedAt = codeSnap.exists && codeSnap.data().createdAt
      ? codeSnap.data().createdAt.toDate() : new Date();
    const buffer = await pdfToBuffer(
      (doc) => drawGiftVoucherPdf(doc, { s, order, code: codeId, codeCreatedAt, validityDays: s.codeValidityDays }),
      { size: "A4", layout: "landscape", margin: 0 }
    );
    return { pdfBase64: buffer.toString("base64") };
  }

  const invoiceNumber = await getOrAssignInvoiceNumber(orderRef, order);
  const buffer = docType === "invoice"
    ? await pdfToBuffer((doc) => drawInvoicePdf(doc, { s, order, invoiceNumber }))
    : await pdfToBuffer((doc) => drawPozPdf(doc, { s, order, pozNumber: "UH" + invoiceNumber.slice(2), invoiceNumber }));

  return { pdfBase64: buffer.toString("base64") };
});

// Odoslanie darčekového poukazu (PDF) e-mailom kupujúcemu — vygeneruje sa
// rovnaký dokument ako pri náhľade, uloží sa a pošle sa naň odkaz.
async function sendVoucherSmtpEmail({ to, name, workshopTitle, url, code, recipientName, giftMessage }) {
  let status = "sent";
  let errorMessage = "";
  const extraParts = [];
  if (recipientName) extraParts.push("Poukaz je pripravený pre: " + recipientName + ".");
  if (giftMessage) extraParts.push("Váš odkaz na poukaze: „" + giftMessage + "“");
  const extraLine = extraParts.join(" ");

  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const template = cfg.voucherEmailTemplate || DEFAULT_VOUCHER_EMAIL_TEMPLATE;
    const html = renderDocumentEmailHtml(template, {
      to_name: name,
      workshop_title: workshopTitle,
      doc_url: url,
      code,
      extra_line: extraLine,
    });
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Darčekový poukaz — kurz „" + workshopTitle + "“",
      html,
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("SMTP odoslanie poukazu zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "darčekový poukaz", code, status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") {
    throw new HttpsError(
      "internal",
      "Odoslanie e-mailu zlyhalo (" + errorMessage + "). Skontrolujte SMTP nastavenia v admin zóne (E-maily)."
    );
  }
}

// Odoslanie certifikátu (PDF) e-mailom účastníkovi — certifikát sa
// generuje na strane prehliadača (canvas), takže hotový súbor príde od
// klienta ako base64; tu sa len uloží do Storage a pošle sa naň odkaz
// (zámerne nie ako príloha).
async function sendCertificateSmtpEmail({ to, name, workshopTitle, url }) {
  let status = "sent";
  let errorMessage = "";
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const template = cfg.certificateEmailTemplate || DEFAULT_CERTIFICATE_EMAIL_TEMPLATE;
    const html = renderDocumentEmailHtml(template, {
      to_name: name,
      workshop_title: workshopTitle,
      doc_url: url,
    });
    await transporter.sendMail(buildMailOptions(cfg, {
      to,
      subject: "Váš certifikát — kurz „" + workshopTitle + "“",
      html,
    }));
  } catch (err) {
    status = "failed";
    errorMessage = String((err && err.message) || err).slice(0, 300);
    console.error("SMTP odoslanie certifikátu zlyhalo:", err);
  }

  try {
    await db.collection("mail").add({
      to, docLabel: "certifikát", status, via: "smtp",
      error: status === "failed" ? errorMessage : null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile do kolekcie mail:", err);
  }

  if (status === "failed") {
    throw new HttpsError("internal", "Odoslanie e-mailu zlyhalo. Skúste to prosím znova.");
  }
}

/**
 * Vyhodnotenie záverečného kvízu — VÝHRADNE na serveri, z vlastnej kópie
 * otázok/správnych odpovedí (WORKSHOPS_QUIZ), nie podľa toho, čo si klient
 * sám vypočíta a pošle. Účastník tak nemôže zapísať vymyslený výsledok
 * (napr. rovno "passed: true" cez konzolu prehliadača) — to isté ID kurzu
 * sa navyše berie z prihlasovacieho tokenu, nie z parametra v URL adrese.
 */
exports.submitQuizResult = onCall(async (request) => {
  const codeId = request.auth?.token?.codeId;
  const workshopId = request.auth?.token?.workshopId;
  if (!codeId || !workshopId) {
    throw new HttpsError("permission-denied", "Kvíz môže odovzdať len prihlásený účastník kurzu.");
  }
  const { answers } = request.data || {};
  if (!Array.isArray(answers)) {
    throw new HttpsError("invalid-argument", "Chýbajú odpovede.");
  }

  const workshop = WORKSHOPS_QUIZ[workshopId];
  const questions = workshop && workshop.quiz && workshop.quiz.questions;
  if (!Array.isArray(questions) || !questions.length) {
    throw new HttpsError("failed-precondition", "Pre tento kurz nie je kvíz k dispozícii.");
  }

  const total = questions.length;
  const cleanAnswers = questions.map((q, i) => {
    const a = answers[i];
    return Number.isInteger(a) ? a : null;
  });
  const correct = questions.filter((q, i) => cleanAnswers[i] === q.correctIndex).length;
  const configuredPassScore = Number(workshop.quiz.passScore);
  const passThreshold = Number.isFinite(configuredPassScore)
    ? Math.max(Math.ceil(total * 0.8), Math.min(configuredPassScore, total))
    : Math.ceil(total * 0.8);
  const passed = correct >= passThreshold;

  await db.collection("quizResults").add({
    codeId,
    workshopId,
    answers: cleanAnswers,
    score: correct,
    total,
    passed,
    completedAt: FieldValue.serverTimestamp(),
  });
  await db.collection("progress").doc(codeId).set(
    { quizCompleted: true, quizScore: correct, quizPassed: passed },
    { merge: true }
  );

  return { correct, total, passed, passThreshold };
});

/**
 * Logo organizácie a podpis lektora sú uložené vo Firebase Storage bez
 * CORS hlavičiek pre kurzy.digistart.sk — prehliadač by ich preto nevedel
 * nakresliť do canvasu (certifikát je vykresľovaný ako obrázok na strane
 * klienta). Namiesto konfigurácie CORS na buckete ich stiahneme tu, na
 * serveri (Admin SDK obchádza CORS úplne, keďže nejde o požiadavku z
 * prehliadača), a pošleme klientovi rovno ako data URL — tie sa dajú
 * nakresliť do canvasu vždy, bez ohľadu na nastavenia bucketu.
 */
function storagePathFromDownloadUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/\/o\/(.+)$/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch (err) {
    return null;
  }
}

async function downloadAsDataUrl(bucket, path) {
  if (!path) return null;
  try {
    const file = bucket.file(path);
    const [[buffer], [meta]] = await Promise.all([file.download(), file.getMetadata()]);
    const contentType = (meta && meta.contentType) || "image/png";
    return "data:" + contentType + ";base64," + buffer.toString("base64");
  } catch (err) {
    console.error("Nepodarilo sa stiahnuť súbor pre certifikát:", path, err);
    return null;
  }
}

exports.getCertificateBranding = onCall(async (request) => {
  const isAdminUser = request.auth?.token?.admin === true;
  const codeId = request.auth?.token?.codeId;
  if (!isAdminUser && !codeId) {
    throw new HttpsError("permission-denied", "Prístup len pre prihláseného účastníka alebo administrátora.");
  }
  const workshopId = isAdminUser ? (request.data && request.data.workshopId) : request.auth?.token?.workshopId;

  const bucket = getStorage().bucket();
  const [generalSnap, workshopSnap] = await Promise.all([
    db.collection("settings").doc("general").get(),
    workshopId ? db.collection("workshops").doc(workshopId).get() : Promise.resolve(null),
  ]);

  const logoPath = storagePathFromDownloadUrl(generalSnap.exists ? generalSnap.data().orgLogoUrl : null);
  const signaturePath = storagePathFromDownloadUrl(
    workshopSnap && workshopSnap.exists ? workshopSnap.data().lecturerSignatureUrl : null
  );

  const [logoDataUrl, signatureDataUrl] = await Promise.all([
    downloadAsDataUrl(bucket, logoPath),
    downloadAsDataUrl(bucket, signaturePath),
  ]);

  return { logoDataUrl, signatureDataUrl };
});

exports.sendCertificateEmail = onCall({ timeoutSeconds: 60 }, async (request) => {
  const codeId = request.auth?.token?.codeId;
  if (!codeId) {
    throw new HttpsError("permission-denied", "Certifikát si môže poslať len prihlásený účastník kurzu.");
  }
  await enforceRateLimit("sendCertificateEmail", codeId, 5, 60);
  const { pdfBase64 } = request.data || {};
  if (!pdfBase64 || typeof pdfBase64 !== "string") {
    throw new HttpsError("invalid-argument", "Chýba súbor certifikátu.");
  }
  // Meno a e-mail sa zámerne neberú od klienta, ale z jeho vlastnej
  // objednávky — nech certifikát nejde na ľubovoľnú adresu zadanú v
  // prehliadači.
  const codeSnap = await db.collection("accessCodes").doc(codeId).get();
  if (!codeSnap.exists) throw new HttpsError("not-found", "Prístupový kód sa nenašiel.");
  const orderId = codeSnap.data().orderId;
  const orderSnap = orderId ? await db.collection("orders").doc(orderId).get() : null;
  if (!orderSnap || !orderSnap.exists || !orderSnap.data().email) {
    throw new HttpsError("failed-precondition", "K tomuto kódu sa nenašla e-mailová adresa.");
  }
  const order = orderSnap.data();

  // Certifikát potvrdzuje absolvovanie kurzu vrátane úspešného kvízu —
  // klientský stav (odomknuté kroky) je len UI pomôcka a dá sa obísť
  // priamym volaním tejto funkcie, preto to tu overíme aj server-side
  // proti skutočnému, uloženému výsledku kvízu.
  const quizSnap = await db.collection("quizResults")
    .where("codeId", "==", codeId)
    .orderBy("completedAt", "desc")
    .limit(1)
    .get();
  if (quizSnap.empty || quizSnap.docs[0].data().passed !== true) {
    throw new HttpsError(
      "failed-precondition",
      "Certifikát je možné poslať až po úspešnom absolvovaní záverečného kvízu."
    );
  }

  // Dĺžka base64 reťazca sa dá overiť pred dekódovaním — zbytočne
  // nealokujeme pamäť pre niečo, čo aj tak odmietneme.
  if (pdfBase64.length > 14 * 1024 * 1024) {
    throw new HttpsError("invalid-argument", "Súbor certifikátu je príliš veľký.");
  }
  let buffer;
  try {
    buffer = Buffer.from(pdfBase64, "base64");
  } catch (err) {
    throw new HttpsError("invalid-argument", "Súbor certifikátu sa nepodarilo spracovať.");
  }
  if (buffer.length > 10 * 1024 * 1024) {
    throw new HttpsError("invalid-argument", "Súbor certifikátu je príliš veľký.");
  }
  // Aspoň základná kontrola, že ide skutočne o PDF (magické číslo na
  // začiatku súboru) — nech sa cez toto pole nedá poslať/uložiť čokoľvek iné.
  if (buffer.length < 5 || buffer.toString("ascii", 0, 5) !== "%PDF-") {
    throw new HttpsError("invalid-argument", "Súbor nie je platné PDF.");
  }

  // Názov kurzu berieme z vlastných (dôveryhodných) dát, nie z toho, čo
  // pošle klient — nech sa v e-maile nedá zobraziť ľubovoľný text.
  const workshopTitle = (WORKSHOPS_QUIZ[order.workshopId] && WORKSHOPS_QUIZ[order.workshopId].title) || "";

  const url = await uploadPdfAndGetUrl(buffer, "certificates/" + codeId + "/" + Date.now() + ".pdf");
  await sendCertificateSmtpEmail({
    to: order.email,
    name: order.name,
    workshopTitle,
    url,
  });

  return { ok: true };
});

/**
 * Vyrobí darčekový poukaz (PDF) a pošle ho kupujúcemu e-mailom.
 *
 * Používa sa z dvoch miest: automaticky pri vydaní prístupového kódu, keď
 * je objednávka označená ako darček, a ručne z admin zóny (napr. keď si
 * zákazník vypýta poukaz znova).
 */
async function buildAndSendGiftVoucher(orderId, order, codeId, sentBy) {
  const settingsSnap = await db.collection("settings").doc("general").get();
  const s = settingsSnap.exists ? settingsSnap.data() : {};

  const workshopSnap = await db.collection("workshops").doc(order.workshopId).get();
  const data = Object.assign({}, order, {
    workshopTitleSnapshot: workshopSnap.exists ? (workshopSnap.data().title || order.workshopId) : order.workshopId,
    workshopSubtitleSnapshot: workshopSnap.exists ? (workshopSnap.data().subtitle || "") : "",
  });

  const codeSnap = await db.collection("accessCodes").doc(codeId).get();
  const codeCreatedAt = codeSnap.exists && codeSnap.data().createdAt
    ? codeSnap.data().createdAt.toDate() : new Date();

  const buffer = await pdfToBuffer(
    (doc) => drawGiftVoucherPdf(doc, { s, order: data, code: codeId, codeCreatedAt, validityDays: s.codeValidityDays }),
    { size: "A4", layout: "landscape", margin: 0 }
  );
  const url = await uploadPdfAndGetUrl(buffer, "vouchers/" + orderId + "/" + codeId + ".pdf");

  await sendVoucherSmtpEmail({
    to: order.email,
    name: order.firstName || order.name,
    workshopTitle: data.workshopTitleSnapshot,
    url,
    code: codeId,
    recipientName: order.giftRecipientName || null,
    giftMessage: order.giftMessage || null,
  });

  await logOrderEvent(orderId, sentBy ? "Darčekový poukaz odoslaný e-mailom." : "Darčekový poukaz odoslaný automaticky po úhrade.", sentBy || "systém");
  await db.collection("orders").doc(orderId).set(
    { lastVoucherSentAt: FieldValue.serverTimestamp(), lastVoucherSentBy: sentBy || "systém" },
    { merge: true }
  );

  return url;
}

exports.sendGiftVoucherEmail = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže odosielať darčekové poukazy.");
  }
  const { orderId, codeId } = request.data || {};
  if (!orderId || !codeId) throw new HttpsError("invalid-argument", "Chýba orderId alebo kód poukazu.");

  const orderSnap = await db.collection("orders").doc(orderId).get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");

  const url = await buildAndSendGiftVoucher(orderId, orderSnap.data(), codeId, request.auth.token.email);
  return { url };
});

exports.sendInvoiceEmail = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže odosielať faktúry.");
  }
  const { orderId } = request.data || {};
  if (!orderId) throw new HttpsError("invalid-argument", "Chýba orderId.");

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");
  const order = orderSnap.data();
  if (order.status === "pending_payment") throw new HttpsError("failed-precondition", "Objednávka ešte nie je uhradená.");

  const settingsSnap = await db.collection("settings").doc("general").get();
  const s = settingsSnap.exists ? settingsSnap.data() : {};

  const workshopSnap = await db.collection("workshops").doc(order.workshopId).get();
  order.workshopTitleSnapshot = workshopSnap.exists ? (workshopSnap.data().title || order.workshopId) : order.workshopId;

  const invoiceNumber = await getOrAssignInvoiceNumber(orderRef, order);
  const buffer = await pdfToBuffer((doc) => drawInvoicePdf(doc, { s, order, invoiceNumber }));
  const url = await uploadPdfAndGetUrl(buffer, "invoices/" + orderId + "/" + invoiceNumber + ".pdf");

  await sendDocumentSmtpEmail({
    to: order.email,
    name: order.firstName || order.name,
    docLabel: "faktúra",
    docNumber: invoiceNumber,
    workshopTitle: order.workshopTitleSnapshot,
    url,
    extraLine: "Suma: " + (order.amount != null ? order.amount : "—") + " € · VS: " + (order.variableSymbol || invoiceNumber.slice(2)),
    docType: "invoice",
  });

  await logOrderEvent(orderId, "Faktúra č. " + invoiceNumber + " odoslaná e-mailom.", request.auth.token.email);
  await db.collection("orders").doc(orderId).set(
    { lastInvoiceSentAt: FieldValue.serverTimestamp(), lastInvoiceSentBy: request.auth.token.email, lastInvoiceNumber: invoiceNumber },
    { merge: true }
  );

  return { invoiceNumber, url };
});

exports.sendPaymentConfirmationEmail = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže odosielať potvrdenia o zaplatení.");
  }
  const { orderId } = request.data || {};
  if (!orderId) throw new HttpsError("invalid-argument", "Chýba orderId.");

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka neexistuje.");
  const order = orderSnap.data();
  if (order.status === "pending_payment") throw new HttpsError("failed-precondition", "Objednávka ešte nie je uhradená.");

  const settingsSnap = await db.collection("settings").doc("general").get();
  const s = settingsSnap.exists ? settingsSnap.data() : {};

  const workshopSnap = await db.collection("workshops").doc(order.workshopId).get();
  order.workshopTitleSnapshot = workshopSnap.exists ? (workshopSnap.data().title || order.workshopId) : order.workshopId;

  const invoiceNumber = await getOrAssignInvoiceNumber(orderRef, order);
  const pozNumber = "UH" + invoiceNumber.slice(2);
  const buffer = await pdfToBuffer((doc) => drawPozPdf(doc, { s, order, pozNumber, invoiceNumber }));
  const url = await uploadPdfAndGetUrl(buffer, "poz/" + orderId + "/" + pozNumber + ".pdf");

  const paidDate = order.paidAt ? order.paidAt.toDate().toLocaleDateString("sk-SK") : "—";
  const paymentMethodLabel = PAYMENT_METHOD_LABELS[order.paymentMethod] || "—";
  await sendDocumentSmtpEmail({
    to: order.email,
    name: order.firstName || order.name,
    docLabel: "potvrdenie o zaplatení",
    docNumber: pozNumber,
    workshopTitle: order.workshopTitleSnapshot,
    url,
    extraLine: "Spôsob úhrady: " + paymentMethodLabel + " · Dátum úhrady: " + paidDate,
    docType: "poz",
  });

  await logOrderEvent(orderId, "Potvrdenie o zaplatení č. " + pozNumber + " odoslané e-mailom.", request.auth.token.email);
  await db.collection("orders").doc(orderId).set(
    { lastPozSentAt: FieldValue.serverTimestamp(), lastPozSentBy: request.auth.token.email, lastPozNumber: pozNumber },
    { merge: true }
  );

  return { pozNumber, url };
});

/* ============================================================
   Platba kartou cez Stripe Checkout
   ============================================================

   Celá platba prebieha na zabezpečenej stránke Stripe — údaje o karte
   sa nikdy nedostanú na náš server ani do našej databázy. My len
   pripravíme platbu a počkáme, kým nám Stripe potvrdí jej prijatie.

   Kľúče sa nikdy neukladajú do kódu, čítajú sa z tajomstiev Firebase:
     firebase functions:secrets:set STRIPE_SECRET_KEY
     firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
*/

function getStripe() {
  const key = STRIPE_SECRET_KEY.value();
  if (!key) {
    throw new HttpsError("failed-precondition", "Platba kartou zatiaľ nie je nastavená.");
  }
  // eslint-disable-next-line global-require
  return require("stripe")(key, { apiVersion: "2024-06-20" });
}

/**
 * Pripraví platbu kartou pre existujúcu objednávku a vráti adresu
 * platobnej stránky Stripe.
 *
 * Sumu berieme výhradne z objednávky uloženej v databáze — nikdy nie
 * z prehliadača, aby sa nedala podvrhnúť.
 */
exports.createStripeCheckout = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const { orderId, returnOrigin } = request.data || {};
  if (!orderId || typeof orderId !== "string") {
    throw new HttpsError("invalid-argument", "Chýba číslo objednávky.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Objednávka neexistuje.");
  }
  const order = snap.data();
  if (order.status !== "pending_payment") {
    throw new HttpsError("failed-precondition", "Táto objednávka už bola uhradená.");
  }

  const amount = Number(order.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpsError("failed-precondition", "Objednávku nie je možné uhradiť kartou.");
  }
  // Stripe neprijme platbu nižšiu než 0,50 €. Bez tejto kontroly by brána
  // vrátila chybu amount_too_small až po odoslaní a zákazník by videl len
  // "platbu sa nepodarilo spustiť", bez vysvetlenia prečo.
  if (amount < STRIPE_MIN_AMOUNT_EUR) {
    throw new HttpsError(
      "failed-precondition",
      "Platba kartou je možná až od " + STRIPE_MIN_AMOUNT_EUR.toFixed(2).replace(".", ",") +
      " €. Pri nižšej sume použite prosím bankový prevod podľa údajov nižšie."
    );
  }

  const workshopSnap = await db.collection("workshops").doc(order.workshopId).get();
  const workshopTitle = workshopSnap.exists
    ? (workshopSnap.data().title || "Online kurz")
    : "Online kurz";

  // Adresu na návrat obmedzíme na povolené domény, aby sa cez ňu nedalo
  // presmerovať účastníka na cudziu stránku.
  const origin = pickAllowedOrigin(returnOrigin);

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    locale: "sk",
    customer_email: order.email || undefined,
    client_reference_id: orderId,
    metadata: { orderId, variableSymbol: order.variableSymbol || "" },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "eur",
        unit_amount: Math.round(amount * 100),
        product_data: {
          name: workshopTitle,
          description: order.groupSize > 1
            ? "Online kurz pre " + order.groupSize + " účastníkov"
            : "Online kurz pre 1 účastníka",
        },
      },
    }],
    success_url: origin + "/platba-uspesna.html?objednavka=" + encodeURIComponent(orderId),
    cancel_url: origin + "/objednavka.html?zrusene=1&objednavka=" + encodeURIComponent(orderId),
  });

  await orderRef.update({
    stripeSessionId: session.id,
    stripeCheckoutStartedAt: FieldValue.serverTimestamp(),
  });

  return { url: session.url };
});

/**
 * Prijíma potvrdenia o platbe priamo od Stripe.
 *
 * Toto je jediné miesto, kde sa objednávka označí ako uhradená kartou —
 * prehliadaču sa v tejto veci nedá veriť, lebo návrat na stránku „platba
 * úspešná“ vie ktokoľvek otvoriť aj bez zaplatenia. Pravosť správy overuje
 * podpis, ktorý Stripe posiela v hlavičke.
 */
exports.stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET], cors: false },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    let event;
    try {
      const stripe = require("stripe")(STRIPE_SECRET_KEY.value(), { apiVersion: "2024-06-20" });
      event = stripe.webhooks.constructEvent(
        req.rawBody,                       // podpis sa overuje z pôvodného tela požiadavky
        req.headers["stripe-signature"],
        STRIPE_WEBHOOK_SECRET.value()
      );
    } catch (err) {
      console.error("Neplatný podpis správy od Stripe:", err && err.message);
      res.status(400).send("Neplatný podpis.");
      return;
    }

    // Odpoveď posielame až po spracovaní, aby Stripe vedel správu zopakovať,
    // ak by sa vydanie kódov nepodarilo.
    try {
      if (event.type === "checkout.session.completed" ||
          event.type === "checkout.session.async_payment_succeeded") {
        const session = event.data.object;
        if (session.payment_status === "paid") {
          await handlePaidCheckout(session);
        }
      }
      res.status(200).send("ok");
    } catch (err) {
      console.error("Spracovanie platby zlyhalo:", err);
      res.status(500).send("Spracovanie zlyhalo.");
    }
  }
);

async function handlePaidCheckout(session) {
  const orderId = (session.metadata && session.metadata.orderId) || session.client_reference_id;
  if (!orderId) {
    console.error("Platba bez čísla objednávky, session:", session.id);
    return;
  }

  const orderSnap = await db.collection("orders").doc(orderId).get();
  if (!orderSnap.exists) {
    console.error("Platba pre neexistujúcu objednávku:", orderId);
    return;
  }
  const order = orderSnap.data();

  // Druhá kontrola sumy — chráni pred prípadom, že by sa platba spárovala
  // s inou objednávkou, než na akú bola vytvorená.
  const expectedCents = Math.round(Number(order.amount) * 100);
  if (Number(session.amount_total) !== expectedCents) {
    console.error(
      "Uhradená suma nesedí s objednávkou:", orderId,
      "očakávané:", expectedCents, "prijaté:", session.amount_total
    );
    await db.collection("orders").doc(orderId).update({
      paymentMismatch: true,
      paymentMismatchAmount: session.amount_total,
    });
    return;
  }

  await issueCodesForOrder(orderId, "card", {
    stripeSessionId: session.id,
    stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
  });
}

/**
 * Zistí stav objednávky pre stránku po návrate z platby.
 *
 * Číslo objednávky je náhodný neuhádnuteľný identifikátor, takže slúži ako
 * kľúč k tejto jedinej objednávke. Zámerne vraciame len to najnutnejšie —
 * žiadne osobné údaje ani prístupové kódy.
 */
exports.getOrderPaymentStatus = onCall(async (request) => {
  const { orderId } = request.data || {};
  if (!orderId || typeof orderId !== "string") {
    throw new HttpsError("invalid-argument", "Chýba číslo objednávky.");
  }
  const snap = await db.collection("orders").doc(orderId).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Objednávka neexistuje.");
  }
  const order = snap.data();
  const workshop = WORKSHOPS_QUIZ[order.workshopId];
  return {
    status: order.status || null,
    paid: order.status === "code_sent",
    emailMasked: maskEmail(order.email || ""),
    // Údaje potrebné na stránke s pokynmi na prevod. Vydávajú sa len tomu,
    // kto pozná (neuhádnuteľné) číslo objednávky, a e-mail zostáva skrytý.
    amount: Number(order.amount) || 0,
    variableSymbol: order.variableSymbol || null,
    firstName: order.firstName || null,
    buyerName: order.name || null,
    workshopTitle: workshop ? workshop.title : null,
    instructionsSent: !!order.paymentInstructionsSentAt,
  };
});

// Zápis udalosti do histórie konkrétnej objednávky (zobrazuje sa v
// admin zóne v detaile účastníka). Na rozdiel od zmien kontaktných
// údajov (pole changes) ide o jednoduchú textovú poznámku — napr.
// "Faktúra odoslaná e-mailom". Zámerne nehádže chybu pri zlyhaní, nech
// zápis do histórie nikdy nezablokuje samotnú akciu (odoslanie e-mailu a pod.).
async function logOrderEvent(orderId, note, editedBy) {
  try {
    await db.collection("orderAuditLog").add({
      orderId,
      note,
      editedBy: editedBy || "systém",
      editedAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať udalosť do histórie objednávky:", err);
  }
}

function maskEmail(email) {
  const at = email.indexOf("@");
  if (at < 1) return "";
  const name = email.slice(0, at);
  const domain = email.slice(at);
  const shown = name.slice(0, Math.min(2, name.length));
  return shown + "•".repeat(Math.max(name.length - shown.length, 1)) + domain;
}

/**
 * Súhrn platieb kartou priamo zo Stripe (sekcia Platby v admin zóne) —
 * skutočné tržby, refundácie a poplatky Stripe, nie len to, čo máme
 * uložené vo vlastnej databáze. Číta sa vždy nanovo pri otvorení, nič
 * sa necachuje.
 *
 * Obmedzené na posledných 100 platieb v danom období (jedna stránka
 * Stripe API) — pre malý/stredný objem objednávok postačuje; ak by
 * časom objem narástol, dá sa doplniť stránkovanie cez starting_after.
 */
exports.getStripePaymentsSummary = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže vidieť platby.");
  }
  const days = Math.min(Math.max(Number(request.data?.days) || 30, 1), 365);
  const sinceUnix = Math.floor((Date.now() - days * 24 * 60 * 60 * 1000) / 1000);

  const stripe = getStripe();
  let charges;
  try {
    charges = await stripe.charges.list({
      limit: 100,
      created: { gte: sinceUnix },
      expand: ["data.balance_transaction"],
    });
  } catch (err) {
    console.error("Načítanie platieb zo Stripe zlyhalo:", err);
    throw new HttpsError("internal", "Platby sa nepodarilo načítať zo Stripe. Skúste to prosím znova.");
  }

  let totalAmount = 0, totalRefunded = 0, totalFees = 0, netAmount = 0, successCount = 0, failedCount = 0;
  const transactions = charges.data.map((c) => {
    const amount = c.amount / 100;
    const refunded = c.amount_refunded / 100;
    const bt = c.balance_transaction && typeof c.balance_transaction === "object" ? c.balance_transaction : null;
    const fee = bt ? bt.fee / 100 : 0;
    const net = bt ? bt.net / 100 : amount - fee;
    if (c.status === "succeeded") {
      totalAmount += amount;
      totalRefunded += refunded;
      totalFees += fee;
      netAmount += net;
      successCount++;
    } else if (c.status === "failed") {
      failedCount++;
    }
    const card = c.payment_method_details && c.payment_method_details.card;
    return {
      id: c.id,
      amount: Math.round(amount * 100) / 100,
      refunded: Math.round(refunded * 100) / 100,
      status: c.status,
      email: c.receipt_email || (c.billing_details && c.billing_details.email) || null,
      createdAt: c.created * 1000,
      cardBrand: card ? card.brand : null,
      last4: card ? card.last4 : null,
    };
  });
  transactions.sort((a, b) => b.createdAt - a.createdAt);

  return {
    days,
    currency: "eur",
    successCount,
    failedCount,
    totalAmount: Math.round(totalAmount * 100) / 100,
    totalRefunded: Math.round(totalRefunded * 100) / 100,
    totalFees: Math.round(totalFees * 100) / 100,
    netAmount: Math.round(netAmount * 100) / 100,
    hasMore: charges.has_more,
    transactions,
  };
});

/* ==========================================================================
   Bankový výpis z Fio banky
   --------------------------------------------------------------------------
   Fio neposiela webhooky — o prijatej platbe sa musíme spýtať sami. Naplánovaná
   funkcia sa každých pár minút opýta na pohyby za posledné dni, nájde prevod,
   ktorého variabilný symbol sedí s čakajúcou objednávkou, a vydá kódy tou istou
   funkciou, akú volá tlačidlo "Označiť ako uhradené" v admin zóne.

   Zámerne NEPOUŽÍVAME endpoint /last/ ("od poslednej zarážky"), hoci je
   pohodlnejší: je to jednorazové čítanie a keby spracovanie po stiahnutí
   zlyhalo, Fio už tie pohyby považuje za prevzaté a druhýkrát ich nepošle.
   Namiesto toho sa vždy pýtame na celé posledné obdobie a duplicitám bránime
   u seba — ID pohybu z Fia je zároveň ID dokumentu v `bankTransactions`,
   takže ten istý prevod nemôže vydať kódy dvakrát ani pri opakovanom behu.

   Token si administrátor vygeneruje v internetbankingu Fio
   (Nastavenia -> API) a uloží príkazom:
     firebase functions:secrets:set FIO_API_TOKEN
   Tokenu stačí oprávnenie NA ČÍTANIE — token, ktorý vie zadávať platby,
   nemá na serveri čo hľadať.
   ========================================================================== */

const FIO_API_BASE = "https://fioapi.fio.cz/v1/rest";

function fioDateString(date) {
  return date.getFullYear() + "-" +
    String(date.getMonth() + 1).padStart(2, "0") + "-" +
    String(date.getDate()).padStart(2, "0");
}

/**
 * Vytiahne hodnotu stĺpca podľa jeho NÁZVU, nie podľa poradia.
 *
 * Fio vracia polia ako column0..column27 a poradie si treba pamätať z
 * dokumentácie. Každý stĺpec však nesie aj vlastný názov ("VS", "Objem",
 * "ID pohybu"), takže hľadanie podľa mena je odolnejšie voči omylu aj voči
 * prípadnej zmene poradia. Názvy sú v odpovedi po česky.
 */
function fioColumn(tx, names) {
  const wanted = names.map((n) => n.toLowerCase());
  for (const key of Object.keys(tx || {})) {
    const col = tx[key];
    if (!col || typeof col !== "object") continue;
    const name = String(col.name || "").trim().toLowerCase();
    if (wanted.includes(name)) return col.value;
  }
  return null;
}

function normalizeFioTransaction(tx) {
  const amount = Number(fioColumn(tx, ["objem", "částka", "ciastka"]));
  const vsRaw = fioColumn(tx, ["vs", "variabilní symbol", "variabilný symbol"]);
  return {
    moveId: String(fioColumn(tx, ["id pohybu", "id operace"]) || "").trim(),
    date: String(fioColumn(tx, ["datum", "dátum"]) || "").slice(0, 10),
    amount: Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0,
    currency: String(fioColumn(tx, ["měna", "mena", "currency"]) || "").toUpperCase(),
    variableSymbol: String(vsRaw == null ? "" : vsRaw).replace(/\D/g, ""),
    counterparty: String(fioColumn(tx, ["název protiúčtu", "nazev protiuctu"]) || "").trim(),
    counterAccount: String(fioColumn(tx, ["protiúčet", "protiucet"]) || "").trim(),
    message: String(fioColumn(tx, ["zpráva pro příjemce", "zprava pro prijemce"]) || "").trim(),
    note: String(fioColumn(tx, ["komentář", "komentar", "poznámka"]) || "").trim(),
    userIdentification: String(fioColumn(tx, ["uživatelská identifikace"]) || "").trim(),
  };
}

async function fetchFioPeriod(token, fromDate, toDate, isRetry) {
  const url = FIO_API_BASE + "/periods/" + encodeURIComponent(token) + "/" +
    fromDate + "/" + toDate + "/transactions.json";
  let res;
  try {
    res = await fetch(url, { headers: { "accept": "application/json" } });
  } catch (err) {
    throw new Error("Fio API je nedostupné: " + (err && err.message ? err.message : err));
  }
  if (res.status === 409) {
    // Fio pustí na jeden token jeden dotaz za 30 sekúnd. Naplánovaný beh a
    // ručné tlačidlo si tak vedia ľahko prekážať — radšej raz počkáme a
    // skúsime znova, než aby sme obsluhu posielali klikať druhýkrát.
    if (isRetry) {
      throw new Error("Fio API: dotazy idú príliš rýchlo za sebou (limit je jeden za 30 sekúnd). Skúste o pol minúty.");
    }
    await new Promise((resolve) => setTimeout(resolve, 33000));
    return await fetchFioPeriod(token, fromDate, toDate, true);
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new Error("Fio API odmietlo token (HTTP " + res.status + "). Overte, či je token platný a nevypršal.");
  }
  if (!res.ok) {
    throw new Error("Fio API vrátilo chybu HTTP " + res.status + ".");
  }
  const text = await res.text();
  if (!text.trim()) return { accountStatement: { transactionList: { transaction: [] } } };
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error("Odpoveď Fio API sa nedá prečítať ako JSON.");
  }
}

/**
 * Nájde objednávku podľa variabilného symbolu.
 *
 * Okrem presnej zhody skúša aj skrátený symbol: variabilný symbol má v
 * bankovom styku najviac 10 číslic a niektoré banky dlhší symbol ticho
 * orežú. Taká zhoda sa ale NIKDY nevydá automaticky — označí sa na ručnú
 * kontrolu, lebo skrátený symbol už nie je jednoznačný.
 */
async function findOrderByVariableSymbol(vs) {
  if (!vs) return null;
  const exact = await db.collection("orders").where("variableSymbol", "==", vs).limit(2).get();
  if (exact.size === 1) {
    return { id: exact.docs[0].id, order: exact.docs[0].data(), exact: true };
  }
  if (exact.size > 1) return { ambiguous: true };

  if (vs.length >= 8) {
    const prefixSnap = await db.collection("orders")
      .where("variableSymbol", ">=", vs)
      .where("variableSymbol", "<=", vs + "\uf8ff")
      .limit(2)
      .get();
    if (prefixSnap.size === 1) {
      return { id: prefixSnap.docs[0].id, order: prefixSnap.docs[0].data(), exact: false };
    }
    if (prefixSnap.size > 1) return { ambiguous: true };
  }
  return null;
}

/**
 * Stiahne pohyby a spáruje ich s objednávkami.
 * Vracia počty pre výpis v admin zóne aj do logu.
 */
async function runFioSync(token, options) {
  const opts = options || {};
  const settings = await getSettings();
  const lookbackDays = Math.min(Math.max(Number(opts.days || settings.fioLookbackDays) || 14, 1), 90);
  const to = new Date();
  const from = new Date(to.getTime() - lookbackDays * 24 * 60 * 60 * 1000);

  const data = await fetchFioPeriod(token, fioDateString(from), fioDateString(to));
  const statement = (data && data.accountStatement) || {};
  const list = (statement.transactionList && statement.transactionList.transaction) || [];

  const result = { fetched: list.length, credits: 0, newRecords: 0, paidAutomatically: 0, forReview: 0, unmatched: 0, errors: 0 };

  for (const raw of list) {
    const tx = normalizeFioTransaction(raw);
    if (!tx.moveId) continue;
    if (tx.amount <= 0) continue;              // odchádzajúce platby nás nezaujímajú
    result.credits++;

    const ref = db.collection("bankTransactions").doc(tx.moveId);
    const snap = await ref.get();
    const existing = snap.exists ? snap.data() : null;
    // Hotové veci sa už nikdy nespracúvajú znova; nespárované skúšame opäť,
    // lebo objednávka mohla medzitým pribudnúť alebo sa opraviť.
    if (existing && ["paid", "already_paid", "matched_manually", "ignored"].includes(existing.status)) continue;

    const base = {
      moveId: tx.moveId,
      date: tx.date,
      amount: tx.amount,
      currency: tx.currency || "EUR",
      variableSymbol: tx.variableSymbol || null,
      counterparty: tx.counterparty || null,
      counterAccount: tx.counterAccount || null,
      message: tx.message || null,
      note: tx.note || null,
      userIdentification: tx.userIdentification || null,
      seenAt: existing ? existing.seenAt : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (!existing) result.newRecords++;

    if (tx.currency && tx.currency !== "EUR") {
      await ref.set(Object.assign({}, base, {
        status: "review", reason: "Platba v inej mene než EUR.", orderId: null,
      }), { merge: true });
      result.forReview++;
      continue;
    }

    const found = await findOrderByVariableSymbol(tx.variableSymbol);

    if (!found) {
      await ref.set(Object.assign({}, base, {
        status: "unmatched",
        reason: tx.variableSymbol ? "K variabilnému symbolu nesedí žiadna objednávka." : "Platba bez variabilného symbolu.",
        orderId: null,
      }), { merge: true });
      result.unmatched++;
      continue;
    }
    if (found.ambiguous) {
      await ref.set(Object.assign({}, base, {
        status: "review", reason: "Variabilnému symbolu zodpovedá viac objednávok.", orderId: null,
      }), { merge: true });
      result.forReview++;
      continue;
    }

    const order = found.order;
    const orderAmount = Math.round((Number(order.amount) || 0) * 100) / 100;

    if (order.status !== "pending_payment") {
      await ref.set(Object.assign({}, base, {
        status: "already_paid",
        reason: "Objednávka už bola vybavená skôr (" + order.status + ").",
        orderId: found.id, orderName: order.name || null, orderAmount,
      }), { merge: true });
      continue;
    }
    if (!found.exact) {
      await ref.set(Object.assign({}, base, {
        status: "review",
        reason: "Variabilný symbol sedí len čiastočne (banka ho zrejme skrátila) — potvrďte ručne.",
        orderId: found.id, orderName: order.name || null, orderAmount,
      }), { merge: true });
      result.forReview++;
      continue;
    }
    if (Math.abs(orderAmount - tx.amount) >= 0.01) {
      await ref.set(Object.assign({}, base, {
        status: "review",
        reason: "Suma nesedí: prišlo " + tx.amount.toFixed(2) + " €, objednávka je na " + orderAmount.toFixed(2) + " €.",
        orderId: found.id, orderName: order.name || null, orderAmount,
      }), { merge: true });
      result.forReview++;
      continue;
    }

    if (settings.fioAutoIssueEnabled === false) {
      await ref.set(Object.assign({}, base, {
        status: "review",
        reason: "Automatické vydávanie kódov je vypnuté v nastaveniach.",
        orderId: found.id, orderName: order.name || null, orderAmount,
      }), { merge: true });
      result.forReview++;
      continue;
    }

    try {
      const issued = await issueCodesForOrder(found.id, "transfer", {
        bankMoveId: tx.moveId,
        bankPaidAt: tx.date || null,
      });
      await ref.set(Object.assign({}, base, {
        status: "paid",
        reason: null,
        orderId: found.id, orderName: order.name || null, orderAmount,
        codes: issued.codes || [],
        issuedAt: FieldValue.serverTimestamp(),
      }), { merge: true });
      result.paidAutomatically++;
      console.log("Fio: objednávka " + found.id + " (VS " + tx.variableSymbol + ") uhradená, kódy vydané.");
    } catch (err) {
      console.error("Fio: vydanie kódov zlyhalo pre objednávku " + found.id + ":", err);
      await ref.set(Object.assign({}, base, {
        status: "review",
        reason: "Vydanie kódov zlyhalo: " + String(err && err.message ? err.message : err).slice(0, 300),
        orderId: found.id, orderName: order.name || null, orderAmount,
      }), { merge: true });
      result.errors++;
    }
  }

  await db.collection("settings").doc("fioSync").set({
    lastRunAt: FieldValue.serverTimestamp(),
    lastResult: result,
    lastError: null,
    accountIban: statement.info && statement.info.iban ? String(statement.info.iban) : null,
  }, { merge: true });

  return result;
}

async function runFioSyncGuarded(token, options) {
  try {
    return await runFioSync(token, options);
  } catch (err) {
    const message = String(err && err.message ? err.message : err).slice(0, 500);
    await db.collection("settings").doc("fioSync").set({
      lastRunAt: FieldValue.serverTimestamp(),
      lastError: message,
    }, { merge: true });
    throw err;
  }
}

exports.fioSync = onSchedule(
  { schedule: "every 5 minutes", timeZone: "Europe/Bratislava", secrets: [FIO_API_TOKEN], timeoutSeconds: 120 },
  async () => {
    const token = (FIO_API_TOKEN.value() || "").trim();
    if (!token) {
      console.log("Fio: token nie je nastavený, preskakujem.");
      return;
    }
    const settings = await getSettings();
    if (settings.fioSyncEnabled === false) {
      console.log("Fio: sťahovanie výpisu je vypnuté v nastaveniach.");
      return;
    }
    const result = await runFioSyncGuarded(token);
    if (result.paidAutomatically || result.unmatched || result.forReview) {
      console.log("Fio výpis:", JSON.stringify(result));
    }
  }
);

/** Tlačidlo "Načítať pohyby teraz" v admin zóne. */
exports.runFioSyncNow = onCall({ secrets: [FIO_API_TOKEN], timeoutSeconds: 120 }, async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže načítať bankový výpis.");
  }
  const token = (FIO_API_TOKEN.value() || "").trim();
  if (!token) {
    throw new HttpsError("failed-precondition",
      "Token pre Fio API nie je nastavený. Nastavte ho príkazom: firebase functions:secrets:set FIO_API_TOKEN");
  }
  const days = Number(request.data && request.data.days) || undefined;
  try {
    return await runFioSyncGuarded(token, { days });
  } catch (err) {
    // Bez tohto by sa v admin zóne zobrazilo len "INTERNAL" — skutočný
    // dôvod (limit dotazov, odmietnutý token, výpadok) by zostal v logu.
    throw new HttpsError("unavailable", String(err && err.message ? err.message : err).slice(0, 400));
  }
});

/**
 * Ručné priradenie prijatej platby k objednávke (keď zákazník poslal
 * chybný variabilný symbol alebo žiadny).
 */
exports.matchBankTransactionToOrder = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže priradiť platbu.");
  }
  const { moveId, orderId } = request.data || {};
  if (!moveId || !orderId) {
    throw new HttpsError("invalid-argument", "Chýba platba alebo objednávka.");
  }
  const txRef = db.collection("bankTransactions").doc(String(moveId));
  const txSnap = await txRef.get();
  if (!txSnap.exists) throw new HttpsError("not-found", "Platba sa nenašla.");
  const tx = txSnap.data();
  if (["paid", "matched_manually"].includes(tx.status)) {
    throw new HttpsError("failed-precondition", "Táto platba už bola priradená.");
  }

  const orderSnap = await db.collection("orders").doc(String(orderId)).get();
  if (!orderSnap.exists) throw new HttpsError("not-found", "Objednávka sa nenašla.");
  const order = orderSnap.data();

  const issued = await issueCodesForOrder(String(orderId), "transfer", {
    bankMoveId: String(moveId),
    bankPaidAt: tx.date || null,
    bankMatchedManually: true,
  });

  await txRef.set({
    status: "matched_manually",
    reason: null,
    orderId: String(orderId),
    orderName: order.name || null,
    orderAmount: Math.round((Number(order.amount) || 0) * 100) / 100,
    codes: issued.codes || [],
    issuedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  return { codes: issued.codes || [], alreadyIssued: !!issued.alreadyIssued };
});

/** Platba, ktorá s kurzami nesúvisí (vrátka, vlastný vklad, iný príjem). */
exports.ignoreBankTransaction = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže skryť platbu.");
  }
  const { moveId, undo } = request.data || {};
  if (!moveId) throw new HttpsError("invalid-argument", "Chýba platba.");
  const ref = db.collection("bankTransactions").doc(String(moveId));
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Platba sa nenašla.");
  if (["paid", "matched_manually"].includes(snap.data().status)) {
    throw new HttpsError("failed-precondition", "Platba, ktorá už vydala kódy, sa skryť nedá.");
  }
  await ref.update({
    status: undo ? "unmatched" : "ignored",
    reason: undo ? "Vrátené medzi nespárované." : "Označené ako platba, ktorá sa kurzov netýka.",
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { status: undo ? "unmatched" : "ignored" };
});

// =====================================================================
//  Návštevnosť verejných stránok
// ---------------------------------------------------------------------
//  Vlastné meranie namiesto externej služby (Google Analytics a pod.).
//  Zámerne sa NEUKLADÁ celá IP adresa ani nič, čím by sa dal návštevník
//  identifikovať: IP sa skráti na sieť (88.212.40.x -> 88.212.40.0),
//  použije sa len na zistenie mesta/kraja a ďalej sa nikam nezapisuje.
//  Návštevník dostane pseudonym (odtlačok), ktorý sa každý deň mení,
//  takže slúži iba na spočítanie unikátnych návštev v rámci jedného dňa
//  a nedá sa ním nikoho sledovať naprieč dňami. Do prehliadača sa
//  neukladá žiadna cookie, preto meranie nepotrebuje súhlas s cookies
//  a započíta všetkých návštevníkov.
// =====================================================================

const VISIT_LOG_DAYS = 90;      // dokedy sa drží zoznam jednotlivých návštev
const VISIT_VISITOR_DAYS = 14;  // dokedy sa držia denné odtlačky návštevníkov
const VISIT_MAX_PER_VISITOR = 200; // poistka proti zahlteniu jedným zdrojom

const VISIT_BOT_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|headless|phantom|lighthouse|monitor|curl|wget|python-requests|okhttp|axios|postman|uptime/i;

// Dátum a hodina v slovenskom čase — aby "dnes" v admin zóne znamenalo
// naozaj dnešný deň, nie deň podľa UTC.
function skDateParts(date) {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Bratislava",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hour12: false,
  });
  const p = {};
  fmt.formatToParts(date).forEach((part) => { p[part.type] = part.value; });
  const hour = p.hour === "24" ? "00" : p.hour;
  return { day: p.year + "-" + p.month + "-" + p.day, hour };
}

// Skrátenie IP na sieť: IPv4 na /24, IPv6 na prvé štyri skupiny.
function shortenIp(ip) {
  const s = String(ip || "").trim();
  if (!s) return null;
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    if (v4.slice(1).some((n) => Number(n) > 255)) return null;
    return v4[1] + "." + v4[2] + "." + v4[3] + ".0";
  }
  if (s.includes(":")) {
    const groups = s.split(":").filter(Boolean).slice(0, 4);
    if (groups.length < 2) return null;
    return groups.join(":") + "::";
  }
  return null;
}

// Mesto/kraj zo skrátenej IP. Odpovede sa ukladajú do vlastnej vyrovnávacej
// pamäte, takže tá istá sieť sa vonku pýta najviac raz za 30 dní.
async function geoForNetwork(prefix) {
  const empty = { city: null, region: null, country: null };
  if (!prefix) return empty;
  const ref = db.collection("geoCache").doc(prefix.replace(/[^0-9a-zA-Z]/g, "_"));
  try {
    const snap = await ref.get();
    const data = snap.exists ? snap.data() : null;
    if (data && data.fetchedAt && Date.now() - data.fetchedAt < 30 * 24 * 3600 * 1000) {
      return data.geo || empty;
    }
  } catch (err) { /* výpadok vyrovnávacej pamäte nesmie zhodiť meranie */ }

  let geo = empty;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(
      "https://ipwho.is/" + encodeURIComponent(prefix) + "?fields=success,city,region,country_code",
      { signal: controller.signal }
    );
    clearTimeout(timer);
    const d = await res.json();
    if (d && d.success) {
      geo = {
        city: d.city ? String(d.city).slice(0, 60) : null,
        region: d.region ? String(d.region).slice(0, 60) : null,
        country: d.country_code ? String(d.country_code).slice(0, 4) : null,
      };
    }
  } catch (err) { /* bez polohy sa návšteva započíta ako neznáma */ }

  try { await ref.set({ geo, fetchedAt: Date.now() }, { merge: true }); } catch (err) { /* nevadí */ }
  return geo;
}

// Zo stránky spravíme krátky kľúč: /kurz-ako-nenaletiet-podvodnikom.html -> kurz-ako-nenaletiet-podvodnikom
function visitPageKey(path) {
  let s = String(path || "/").split("?")[0].split("#")[0];
  s = s.replace(/^.*\//, "").replace(/\.html?$/i, "");
  s = s.toLowerCase().replace(/[^a-z0-9-]/g, "");
  return s || "uvod";
}

function visitSourceKey(utm, referrer) {
  const src = String((utm && utm.source) || "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40);
  if (src) return src;
  let host = "";
  try { host = new URL(String(referrer || "")).hostname.toLowerCase(); } catch (err) { host = ""; }
  if (!host) return "priamo";
  host = host.replace(/^www\./, "");
  if (host.endsWith("digistart.sk")) return "priamo";
  if (host.includes("google")) return "google";
  if (host.includes("facebook") || host.includes("fb.")) return "facebook";
  if (host.includes("instagram")) return "instagram";
  if (host.includes("youtube")) return "youtube";
  if (host.includes("seznam")) return "seznam";
  if (host.includes("bing")) return "bing";
  return host.replace(/[^a-z0-9.-]/g, "").slice(0, 40) || "iné";
}

function parseVisitClient(ua) {
  const s = String(ua || "");
  let device = "Počítač";
  if (/ipad|tablet|playbook|silk/i.test(s)) device = "Tablet";
  else if (/mobi|iphone|ipod|android.*mobile|windows phone/i.test(s)) device = "Mobil";

  let browser = "Iný";
  if (/edg\//i.test(s)) browser = "Edge";
  else if (/opr\/|opera/i.test(s)) browser = "Opera";
  else if (/samsungbrowser/i.test(s)) browser = "Samsung";
  else if (/firefox\//i.test(s)) browser = "Firefox";
  else if (/chrome\//i.test(s)) browser = "Chrome";
  else if (/safari\//i.test(s)) browser = "Safari";

  let system = "Iný";
  if (/windows/i.test(s)) system = "Windows";
  else if (/iphone|ipad|ipod/i.test(s)) system = "iOS";
  else if (/mac os x/i.test(s)) system = "macOS";
  else if (/android/i.test(s)) system = "Android";
  else if (/linux/i.test(s)) system = "Linux";

  return { device, browser, system };
}

// Kľúč do mapy počítadiel — bez znakov, ktoré Firestore v názvoch polí
// nemá rád, a bez prázdnej hodnoty.
function counterKey(value, fallback) {
  const s = String(value == null ? "" : value).replace(/[.[\]/*~`$#]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return s || fallback;
}

exports.recordVisit = onCall(async (request) => {
  const data = request.data || {};
  const raw = request.rawRequest || {};
  const headers = raw.headers || {};

  const ua = String(headers["user-agent"] || "").slice(0, 400);
  if (!ua || VISIT_BOT_RE.test(ua)) return { ok: false };

  const forwarded = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
  const network = shortenIp(forwarded || raw.ip || "");

  const now = new Date();
  const { day, hour } = skDateParts(now);

  // Denne sa meniaci pseudonym. Rovnaký návštevník má v rámci dňa rovnaký
  // odtlačok, zajtra už úplne iný — spätne sa z neho nedá zistiť, kto to bol.
  const fingerprint = crypto.createHash("sha256")
    .update(day + "|" + (network || "?") + "|" + ua)
    .digest("hex").slice(0, 32);

  const visitorRef = db.collection("visitsDaily").doc(day).collection("visitors").doc(fingerprint);
  let isNewVisitor = false;
  try {
    await visitorRef.create({ day, views: 1, firstAt: FieldValue.serverTimestamp() });
    isNewVisitor = true;
  } catch (err) {
    const snap = await visitorRef.get();
    const seen = (snap.exists && snap.data().views) || 0;
    if (seen >= VISIT_MAX_PER_VISITOR) return { ok: false };
    await visitorRef.update({ views: FieldValue.increment(1) });
  }

  const geo = await geoForNetwork(network);
  const client = parseVisitClient(ua);
  const page = visitPageKey(data.path);
  const source = visitSourceKey(data.utm, data.referrer);
  const isSlovak = !geo.country || geo.country === "SK";
  const regionKey = isSlovak ? counterKey(geo.region, "neznámy kraj") : "zahraničie";
  const campaign = counterKey((data.utm && data.utm.campaign) || "", "");

  const inc = FieldValue.increment(1);
  const update = {
    day,
    views: inc,
    uniques: isNewVisitor ? inc : FieldValue.increment(0),
    pages: { [page]: inc },
    hours: { [hour]: inc },
    sources: { [source]: inc },
    regions: { [regionKey]: inc },
    devices: { [client.device]: inc },
    browsers: { [client.browser]: inc },
    systems: { [client.system]: inc },
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (isSlovak && geo.city) update.cities = { [counterKey(geo.city, "neznáme")]: inc };
  if (campaign) update.campaigns = { [campaign]: inc };

  await db.collection("visitsDaily").doc(day).set(update, { merge: true });

  // Zoznam posledných návštev — na nazretie "čo sa deje práve teraz".
  // Obsahuje len skrátenú sieť, nie celú IP adresu.
  await db.collection("visitsLog").add({
    day,
    at: FieldValue.serverTimestamp(),
    page,
    path: String(data.path || "").slice(0, 120),
    city: isSlovak ? geo.city : null,
    region: regionKey,
    country: geo.country || null,
    source,
    campaign: campaign || null,
    device: client.device,
    browser: client.browser,
    system: client.system,
    network: network || null,
    isNewVisitor,
  });

  return { ok: true };
});

// Denné upratovanie: staré záznamy sa mažú samé, aby databáza nerástla
// donekonečna a aby sa údaje nedržali dlhšie, než je potrebné. Po upratovaní
// sa v tej istej úlohe spustí aj automatická záloha, ak je zapnutá.
exports.cleanupVisits = onSchedule(
  { schedule: "35 3 * * *", timeZone: "Europe/Bratislava", timeoutSeconds: 540, memory: "512MiB" },
  async () => {
    const dayMs = 24 * 3600 * 1000;
    const logCutoff = new Date(Date.now() - VISIT_LOG_DAYS * dayMs);
    let removedLog = 0;
    for (let i = 0; i < 20; i++) {
      const snap = await db.collection("visitsLog").where("at", "<", logCutoff).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      removedLog += snap.size;
      if (snap.size < 400) break;
    }

    // Denné odtlačky návštevníkov (slúžia len na spočítanie unikátnych
    // návštev v daný deň) sa po dvoch týždňoch mažú — súhrnné čísla
    // v dokumente dňa zostávajú.
    const visitorCutoff = skDateParts(new Date(Date.now() - VISIT_VISITOR_DAYS * dayMs)).day;
    const daysSnap = await db.collection("visitsDaily").get();
    let removedVisitors = 0;
    for (const dayDoc of daysSnap.docs) {
      if (dayDoc.id >= visitorCutoff) continue;
      for (let i = 0; i < 20; i++) {
        const vis = await dayDoc.ref.collection("visitors").limit(400).get();
        if (vis.empty) break;
        const batch = db.batch();
        vis.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        removedVisitors += vis.size;
        if (vis.size < 400) break;
      }
    }

    console.log("cleanupVisits: zmazaných " + removedLog + " záznamov návštev, " + removedVisitors + " denných odtlačkov");

    // Zlyhanie zálohy nesmie znehodnotiť výsledok upratovania — zaznamenáme ho a skončíme.
    try {
      await runScheduledBackup();
    } catch (err) {
      console.error("Automatická záloha zlyhala:", err);
    }
  }
);

// =====================================================================
//  Marketingové rozhranie pre externého agenta — VÝHRADNE NA ČÍTANIE
// ---------------------------------------------------------------------
//  Slúži na to, aby si externý nástroj (napr. agent v ChatGPT) vedel
//  sám stiahnuť čísla o návštevnosti a predaji.
//
//  Zámerne vracia LEN SÚHRNY. Nikdy nie meno, e-mail, prístupový kód,
//  IP adresu ani jednotlivú objednávku. Vďaka tomu z portálu neodchádza
//  žiadny osobný údaj a netreba do Ochrany osobných údajov dopĺňať
//  ďalšieho sprostredkovateľa.
//
//  Prístup je chránený vlastným kľúčom (settings/marketingApi), nie
//  prihlasovacími údajmi do admin zóny. Kľúč sa dá kedykoľvek vymeniť
//  z admin zóny a rozhranie nevie nič zapísať ani zmeniť.
// =====================================================================

// Vlastná kolekcia, nie settings/ — tú smie čítať aj prihlásený účastník.
const MARKETING_API_COL = "internalConfig";
const MARKETING_API_DOC = "marketingApi";

function novyMarketingKluc() {
  return "mk_" + crypto.randomBytes(24).toString("hex");
}

async function nacitajMarketingKluc() {
  const snap = await db.collection(MARKETING_API_COL).doc(MARKETING_API_DOC).get();
  return snap.exists ? (snap.data().key || null) : null;
}

/** Admin zóna: zobrazí aktuálny kľúč (alebo oznámi, že ešte nie je). */
exports.getMarketingApiKey = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor.");
  }
  const snap = await db.collection(MARKETING_API_COL).doc(MARKETING_API_DOC).get();
  if (!snap.exists || !snap.data().key) return { key: null };
  const d = snap.data();
  return {
    key: d.key,
    createdAt: d.createdAt ? d.createdAt.toDate().toISOString() : null,
    lastUsedAt: d.lastUsedAt ? d.lastUsedAt.toDate().toISOString() : null,
    callCount: d.callCount || 0,
  };
});

/** Admin zóna: vytvorí nový kľúč. Starý tým okamžite prestane platiť. */
exports.rotateMarketingApiKey = onCall(async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor.");
  }
  const key = novyMarketingKluc();
  await db.collection(MARKETING_API_COL).doc(MARKETING_API_DOC).set({
    key,
    createdAt: FieldValue.serverTimestamp(),
    createdBy: request.auth.token.email || null,
    lastUsedAt: null,
    callCount: 0,
  });
  await db.collection("activityLog").add({
    type: "settings",
    note: "Vygenerovaný nový kľúč k marketingovému rozhraniu (starý prestal platiť).",
    by: request.auth.token.email || null,
    createdAt: FieldValue.serverTimestamp(),
  });
  return { key };
});

function marketingDenKluc(date) {
  return skDateParts(date).day;
}

function zoznamDni(odDen, doDen) {
  const out = [];
  const d = new Date(odDen + "T12:00:00Z");
  const koniec = new Date(doDen + "T12:00:00Z");
  while (d <= koniec && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function pripocitaj(ciel, zdroj) {
  Object.entries(zdroj || {}).forEach(([k, v]) => {
    const n = Number(v) || 0;
    if (n > 0) ciel[k] = (ciel[k] || 0) + n;
  });
}

function zaokruhli(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function zoradene(mapa, limit) {
  return Object.fromEntries(
    Object.entries(mapa).sort((a, b) => b[1] - a[1]).slice(0, limit || 20)
  );
}

exports.marketingStats = onRequest({ cors: true }, async (req, res) => {
  try {
    if (req.method !== "GET") {
      res.status(405).json({ chyba: "Podporovaná je len metóda GET." });
      return;
    }

    const hlavicka = String(req.get("authorization") || "");
    const podany = hlavicka.toLowerCase().startsWith("bearer ")
      ? hlavicka.slice(7).trim()
      : String(req.query.key || "").trim();

    const ulozeny = await nacitajMarketingKluc();
    if (!ulozeny) {
      res.status(503).json({ chyba: "Rozhranie zatiaľ nie je zapnuté. Vygenerujte kľúč v admin zóne." });
      return;
    }
    // Porovnanie odolné voči meraniu času. Buffery musia mať rovnakú dĺžku,
    // inak timingSafeEqual vyhodí výnimku — pri kľúči s viacbajtovými znakmi
    // by sa tak namiesto čistého 401 vrátila chyba 500.
    const a = Buffer.alloc(96);
    const b = Buffer.alloc(96);
    a.write(podany, "utf8");
    b.write(ulozeny, "utf8");
    if (!podany || !crypto.timingSafeEqual(a, b)) {
      // Diagnostika, ktorá pomôže nájsť príčinu bez toho, aby prezradila
      // kľúč: povie len ako prišiel, akú mal dĺžku a či sedí známa predpona.
      const schema = hlavicka ? hlavicka.split(" ")[0].toLowerCase() : "(žiadna hlavička Authorization)";
      res.status(401).json({
        chyba: "Neplatný kľúč.",
        diagnostika: {
          hlavickaAuthorization: schema,
          kluc: podany ? "prišiel" : "neprišiel žiadny",
          dlzkaPodaneho: podany.length,
          ocakavanaDlzka: ulozeny.length,
          zacinaSpravne: podany.startsWith("mk_"),
          maBieleZnaky: /\s/.test(podany),
        },
      });
      return;
    }

    try {
      await enforceRateLimit("marketingStats", "agent", 120, 60);
    } catch (err) {
      res.status(429).json({ chyba: "Príliš veľa požiadaviek. Limit je 120 volaní za hodinu." });
      return;
    }

    const dnes = marketingDenKluc(new Date());
    const doDen = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.do || "")) ? String(req.query.do) : dnes;
    const predvolenyOd = marketingDenKluc(new Date(Date.now() - 29 * 24 * 3600 * 1000));
    const odDen = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.od || "")) ? String(req.query.od) : predvolenyOd;
    if (odDen > doDen) {
      res.status(400).json({ chyba: "Dátum „od“ je neskorší než „do“." });
      return;
    }
    const dni = zoznamDni(odDen, doDen);
    const odDatum = new Date(odDen + "T00:00:00+02:00");
    const doDatum = new Date(doDen + "T23:59:59+02:00");

    /* ---------- návštevnosť ---------- */
    const navstevy = await db.collection("visitsDaily")
      .where(FieldPath.documentId(), ">=", odDen)
      .where(FieldPath.documentId(), "<=", doDen)
      .get();

    let zobrazenia = 0, unikatni = 0;
    const stranky = {}, zdroje = {}, kraje = {}, mesta = {}, zariadenia = {}, hodiny = {}, kampane = {};
    const poDnochMapa = {};
    navstevy.docs.forEach((doc) => {
      const d = doc.data() || {};
      const v = Number(d.views) || 0, u = Number(d.uniques) || 0;
      zobrazenia += v; unikatni += u;
      poDnochMapa[doc.id] = { zobrazenia: v, unikatniNavstevnici: u };
      pripocitaj(stranky, d.pages); pripocitaj(zdroje, d.sources);
      pripocitaj(kraje, d.regions); pripocitaj(mesta, d.cities);
      pripocitaj(zariadenia, d.devices); pripocitaj(hodiny, d.hours);
      pripocitaj(kampane, d.campaigns);
    });

    /* ---------- objednávky ---------- */
    const objednavkySnap = await db.collection("orders")
      .where("createdAt", ">=", odDatum)
      .where("createdAt", "<=", doDatum)
      .get();

    let uhradene = 0, cakajuce = 0, trzby = 0, darceky = 0, objednavkySpolu = 0, darovane = 0;
    const podlaKurzu = {}, podlaPlatby = {}, podlaZdroja = {}, kupony = {};
    objednavkySnap.docs.forEach((doc) => {
      const o = doc.data() || {};
      // Ručne a hromadne darované kódy nie sú predaj — nikto si ich
      // neobjednal. Keby sa rátali, 40 darovaných prístupov by vyzeralo
      // ako 40 objednávok a konverzia z návštevy by stratila zmysel.
      if (o.manual) { darovane++; return; }
      objednavkySpolu++;
      const suma = Number(o.amount) || 0;
      const zaplatene = o.status === "code_sent";
      if (zaplatene) { uhradene++; trzby += suma; } else if (o.status === "pending_payment") cakajuce++;
      if (o.isGift) darceky++;

      const kurz = o.workshopId || "neznámy";
      if (!podlaKurzu[kurz]) podlaKurzu[kurz] = { objednavky: 0, uhradene: 0, trzby: 0 };
      podlaKurzu[kurz].objednavky++;
      if (zaplatene) { podlaKurzu[kurz].uhradene++; podlaKurzu[kurz].trzby = zaokruhli(podlaKurzu[kurz].trzby + suma); }

      if (zaplatene && o.paymentMethod) podlaPlatby[o.paymentMethod] = (podlaPlatby[o.paymentMethod] || 0) + 1;

      const zdroj = (o.utm && o.utm.source) || "priamo";
      if (!podlaZdroja[zdroj]) podlaZdroja[zdroj] = { objednavky: 0, trzby: 0 };
      podlaZdroja[zdroj].objednavky++;
      if (zaplatene) podlaZdroja[zdroj].trzby = zaokruhli(podlaZdroja[zdroj].trzby + suma);

      if (o.couponApplied) {
        if (!kupony[o.couponApplied]) kupony[o.couponApplied] = { pouzitia: 0, uhradene: 0, trzby: 0 };
        kupony[o.couponApplied].pouzitia++;
        if (zaplatene) {
          kupony[o.couponApplied].uhradene++;
          kupony[o.couponApplied].trzby = zaokruhli(kupony[o.couponApplied].trzby + suma);
        }
      }
    });

    /* ---------- zľavové kódy a partneri ---------- */
    const kodySnap = await db.collection("discountCodes").get();
    const kodyInfo = {};
    kodySnap.docs.forEach((doc) => {
      const c = doc.data() || {};
      kodyInfo[doc.id] = {
        partnersky: c.isAffiliate === true,
        provizia: Number(c.commissionPercent) || 0,
      };
    });

    const klikySnap = await db.collection("affiliateClicks")
      .where("day", ">=", odDen).where("day", "<=", doDen).get();
    const kliky = {};
    klikySnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      if (d.code) kliky[d.code] = (kliky[d.code] || 0) + (Number(d.count) || 0);
    });

    const zlavoveKody = [];
    const partneri = [];
    Object.entries(kupony).forEach(([kod, u]) => {
      const info = kodyInfo[kod] || { partnersky: false, provizia: 0 };
      const zaznam = { kod, pouzitia: u.pouzitia, uhradene: u.uhradene, trzby: zaokruhli(u.trzby) };
      if (info.partnersky) {
        partneri.push(Object.assign(zaznam, {
          kliky: kliky[kod] || 0,
          provizia: zaokruhli(u.trzby * (info.provizia / 100)),
          provizneePercento: info.provizia,
        }));
      } else {
        zlavoveKody.push(zaznam);
      }
    });
    // Partner mohol mať kliky aj bez objednávky — nech to nezmizne.
    Object.entries(kliky).forEach(([kod, pocet]) => {
      if (partneri.some((p) => p.kod === kod)) return;
      if (!kodyInfo[kod] || !kodyInfo[kod].partnersky) return;
      partneri.push({
        kod, kliky: pocet, pouzitia: 0, uhradene: 0, trzby: 0,
        provizia: 0, provizneePercento: kodyInfo[kod].provizia,
      });
    });

    /* ---------- kurzy: dokončenosť a hodnotenia ---------- */
    const [kurzySnap, vysledkySnap, spatnaSnap] = await Promise.all([
      db.collection("workshops").get(),
      db.collection("quizResults").where("passed", "==", true).get(),
      db.collection("feedback").where("createdAt", ">=", odDatum).where("createdAt", "<=", doDatum).get(),
    ]);
    const dokoncili = {};
    vysledkySnap.docs.forEach((doc) => {
      const w = (doc.data() || {}).workshopId || "neznámy";
      dokoncili[w] = (dokoncili[w] || 0) + 1;
    });
    const hodnotenia = {};
    spatnaSnap.docs.forEach((doc) => {
      const f = doc.data() || {};
      const w = f.workshopId || "neznámy";
      const r = Number(f.rating);
      if (!Number.isFinite(r)) return;
      if (!hodnotenia[w]) hodnotenia[w] = { sucet: 0, pocet: 0 };
      hodnotenia[w].sucet += r; hodnotenia[w].pocet++;
    });
    const kurzy = kurzySnap.docs.map((doc) => {
      const w = doc.data() || {};
      const h = hodnotenia[doc.id];
      return {
        kurz: doc.id,
        nazov: w.title || doc.id,
        cena: Number(w.price) || 0,
        objednavkyVObdobi: (podlaKurzu[doc.id] || {}).objednavky || 0,
        uhradeneVObdobi: (podlaKurzu[doc.id] || {}).uhradene || 0,
        trzbyVObdobi: zaokruhli((podlaKurzu[doc.id] || {}).trzby || 0),
        dokonciliCelkovo: dokoncili[doc.id] || 0,
        priemerneHodnotenie: h ? zaokruhli(h.sucet / h.pocet) : null,
        pocetHodnoteniVObdobi: h ? h.pocet : 0,
      };
    });

    /* ---------- odpoveď ---------- */
    const pocetDni = dni.length;
    const odpoved = {
      obdobie: { od: odDen, do: doDen, pocetDni },
      poznamka: "Iba súhrnné čísla. Rozhranie zámerne neposkytuje mená, e-maily, prístupové kódy ani jednotlivé objednávky.",
      navstevnost: {
        zobrazenia,
        unikatniNavstevnici: unikatni,
        priemerneZobrazeniaZaDen: pocetDni ? Math.round(zobrazenia / pocetDni) : 0,
        zobrazeniNaNavstevnika: unikatni ? zaokruhli(zobrazenia / unikatni) : null,
        poDnoch: dni.map((d) => Object.assign({ den: d }, poDnochMapa[d] || { zobrazenia: 0, unikatniNavstevnici: 0 })),
        zdroje: zoradene(zdroje), stranky: zoradene(stranky), kraje: zoradene(kraje),
        mesta: zoradene(mesta, 15), zariadenia: zoradene(zariadenia), kampane: zoradene(kampane),
        hodiny,
      },
      predaj: {
        objednavkySpolu,
        uhradene,
        cakajuceNaUhradu: cakajuce,
        trzby: zaokruhli(trzby),
        priemernaUhradenaObjednavka: uhradene ? zaokruhli(trzby / uhradene) : null,
        konverziaZNavstevnikaVPercentach: unikatni ? zaokruhli((objednavkySpolu / unikatni) * 100) : null,
        darcekoveObjednavky: darceky,
        darovanePristupy: darovane,
        podlaKurzu, podlaSposobuPlatby: podlaPlatby, podlaZdroja,
      },
      zlavoveKody: zlavoveKody.sort((a, b) => b.trzby - a.trzby),
      partneri: partneri.sort((a, b) => b.trzby - a.trzby),
      kurzy,
    };

    await db.collection(MARKETING_API_COL).doc(MARKETING_API_DOC).set({
      lastUsedAt: FieldValue.serverTimestamp(),
      callCount: FieldValue.increment(1),
    }, { merge: true });

    res.set("Cache-Control", "no-store");
    res.status(200).json(odpoved);
  } catch (err) {
    console.error("marketingStats zlyhalo:", err);
    res.status(500).json({ chyba: "Údaje sa nepodarilo pripraviť." });
  }
});

// =====================================================================
//  Hromadné darovanie prístupových kódov
// ---------------------------------------------------------------------
//  Napríklad poďakovanie účastníkom offline workshopov: zo zoznamu mien
//  a e-mailov vytvorí každému vlastný kód a pošle mu e-mail s
//  poďakovaním. Objednávky majú nulovú sumu a príznaky manual + bulkBatch,
//  takže nezvyšujú tržby a v štatistikách sa dajú odlíšiť od predaja.
//
//  Na rozdiel od uvítacieho e-mailu nehovorí "ďakujeme, že ste si zakúpili
//  kurz" — títo ľudia nič nekúpili. A na rozdiel od neho chybu odoslania
//  nezhltne: pri hromadnom posielaní musí byť jasné, komu e-mail prišiel.
// =====================================================================

const DEFAULT_GIFT_CODE_EMAIL_TEMPLATE = documentEmailShell(`          <tr>
            <td style="padding:36px 40px 8px;">
              <p style="margin:0 0 18px;font-size:17px;line-height:1.6;color:#10322f;">Dobrý deň, <strong>{{to_name}}</strong>,</p>
              <p style="margin:0 0 8px;font-size:17px;line-height:1.6;color:#10322f;white-space:pre-line;">{{custom_message}}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 40px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="background-color:#e7f0ea;border:2px solid #1e6a53;border-radius:12px;padding:20px;">
                    <div style="font-size:11px;letter-spacing:.15em;color:#33514c;text-transform:uppercase;margin-bottom:8px;">Váš prístupový kód</div>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:bold;letter-spacing:.12em;color:#10322f;">{{code}}</div>
                    <div style="font-size:13px;color:#33514c;margin-top:8px;">Kurz: {{workshop_title}}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 40px 8px;">
              <p style="margin:0 0 12px;font-size:15px;font-weight:bold;color:#10322f;">Ako začať:</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td width="32" valign="top" style="padding-bottom:10px;"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">1</div></td>
                  <td valign="top" style="padding-bottom:10px;font-size:15px;line-height:1.55;color:#10322f;">Kliknite na zelené tlačidlo nižšie — kód sa do prihlásenia vyplní sám.</td>
                </tr>
                <tr>
                  <td width="32" valign="top" style="padding-bottom:10px;"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">2</div></td>
                  <td valign="top" style="padding-bottom:10px;font-size:15px;line-height:1.55;color:#10322f;">Napíšte svoje meno a stlačte „Vstúpiť do kurzu".</td>
                </tr>
                <tr>
                  <td width="32" valign="top"><div style="width:22px;height:22px;border-radius:50%;background-color:#12554a;color:#fdfaf4;font-size:13px;font-weight:bold;text-align:center;line-height:22px;">3</div></td>
                  <td valign="top" style="font-size:15px;line-height:1.55;color:#10322f;">Kurzom si prejdete vlastným tempom — kedykoľvek sa môžete vrátiť presne tam, kde ste skončili.</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:28px 40px 8px;">
              <a href="{{login_url}}" style="display:inline-block;background-color:#12554a;color:#fdfaf4;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 36px;border-radius:999px;">Otvoriť kurz</a>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 40px 0;">
              <p style="margin:0;font-size:14px;line-height:1.6;color:#33514c;text-align:center;">{{valid_until}}</p>
            </td>
          </tr>`, "#1e6a53");

/** Pošle e-mail s darovaným kódom. Na rozdiel od uvítacieho chybu vráti. */
async function sendGiftCodeEmail({ to, name, code, workshopId, workshopTitle, message, subject, validUntil }) {
  let ok = true;
  let error = null;
  try {
    const { transporter, cfg } = await getSmtpTransporter();
    const html = renderDocumentEmailHtml(DEFAULT_GIFT_CODE_EMAIL_TEMPLATE, {
      to_name: name,
      code,
      workshop_title: workshopTitle,
      custom_message: message,
      login_url: "https://kurzy.digistart.sk/prihlasenie.html?kod=" + encodeURIComponent(code),
      valid_until: validUntil ? "Prístup ku kurzu máte do " + validUntil + "." : "",
    });
    await transporter.sendMail(buildMailOptions(cfg, { to, subject, html }));
  } catch (err) {
    ok = false;
    error = String((err && err.message) || err).slice(0, 300);
    console.error("Odoslanie darovaného kódu zlyhalo:", to, err);
  }
  try {
    await db.collection("mail").add({
      to, code, codes: [code], workshopId, kind: "gift",
      status: ok ? "sent" : "failed", via: "smtp", error,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("Nepodarilo sa zapísať záznam o e-maile:", err);
  }
  return { ok, error };
}

const BULK_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const BULK_MAX = 100;

exports.bulkGenerateCodes = onCall({ timeoutSeconds: 540 }, async (request) => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Len administrátor môže darovať kódy.");
  }
  const { workshopId, batchName, subject, message, rows, dryRun } = request.data || {};
  if (!workshopId || !WORKSHOPS_QUIZ[workshopId]) {
    throw new HttpsError("invalid-argument", "Neznámy kurz.");
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new HttpsError("invalid-argument", "Zoznam je prázdny.");
  }
  if (rows.length > BULK_MAX) {
    throw new HttpsError("invalid-argument", "Naraz sa dá spracovať najviac " + BULK_MAX + " ľudí.");
  }
  const sprava = String(message || "").trim().slice(0, 3000);
  const predmet = String(subject || "").trim().slice(0, 200);
  const skupina = String(batchName || "").trim().slice(0, 120) || "Hromadne darované kódy";
  if (!dryRun && (!sprava || !predmet)) {
    throw new HttpsError("invalid-argument", "Chýba predmet alebo text e-mailu.");
  }

  // ---- kontrola zoznamu ----
  const videne = new Set();
  const plan = rows.map((r) => {
    const emailPovodny = String((r && r.email) || "").trim();
    const email = emailPovodny.toLowerCase();
    const firstName = String((r && r.firstName) || "").trim().slice(0, 60);
    const lastName = String((r && r.lastName) || "").trim().slice(0, 60);
    let stav = "ok";
    if (!firstName) stav = "chyba-meno";
    else if (!BULK_EMAIL_RE.test(email)) stav = "chyba-email";
    else if (videne.has(email)) stav = "duplicita";
    videne.add(email);
    return { firstName, lastName, email, emailPovodny, stav };
  });

  // Kto už k tomuto kurzu prístup má, nedostane druhý kód — aj keby sa
  // hromadné odoslanie spustilo omylom dvakrát.
  for (const p of plan) {
    if (p.stav !== "ok") continue;
    const varianty = Array.from(new Set([p.email, p.emailPovodny]));
    for (const e of varianty) {
      const snap = await db.collection("orders")
        .where("email", "==", e)
        .where("workshopId", "==", workshopId)
        .where("status", "==", "code_sent")
        .limit(1).get();
      if (!snap.empty) { p.stav = "uz-ma-pristup"; break; }
    }
  }

  const verejne = (p) => ({ firstName: p.firstName, lastName: p.lastName, email: p.email, stav: p.stav });
  if (dryRun) return { plan: plan.map(verejne) };

  // ---- vytvorenie kódov a odoslanie ----
  const workshopSnap = await db.collection("workshops").doc(workshopId).get();
  const workshopTitle = (workshopSnap.exists && workshopSnap.data().title) || WORKSHOPS_QUIZ[workshopId].title || workshopId;
  const settings = await getSettings();
  const dni = Number(settings.codeValidityDays) || 0;
  const platnostDo = dni > 0
    ? new Date(Date.now() + dni * 24 * 3600 * 1000).toLocaleDateString("sk-SK", { timeZone: "Europe/Bratislava" })
    : null;
  const kto = request.auth.token.email || null;

  const results = [];
  for (const p of plan) {
    if (p.stav !== "ok") { results.push(verejne(p)); continue; }
    try {
      const orderRef = db.collection("orders").doc();
      const now = FieldValue.serverTimestamp();
      const participantName = fullName(p.firstName, p.lastName);
      await orderRef.set({
        name: participantName,
        firstName: p.firstName,
        lastName: p.lastName,
        email: p.email,
        workshopId,
        amount: 0,
        variableSymbol: null,
        status: "code_sent",
        paymentMethod: "free",
        createdAt: now,
        paidAt: now,
        codeIssuedAt: now,
        manual: true,
        bulkBatch: skupina,
      });
      const code = await issueUniqueCode();
      await db.collection("accessCodes").doc(code).set({
        code, workshopId, orderId: orderRef.id,
        firstName: p.firstName, lastName: p.lastName, participantName,
        createdAt: FieldValue.serverTimestamp(), active: true,
      });
      const mail = await sendGiftCodeEmail({
        to: p.email, name: p.firstName, code, workshopId, workshopTitle,
        message: sprava, subject: predmet, validUntil: platnostDo,
      });
      await logOrderEvent(orderRef.id,
        "Prístupový kód darovaný hromadne („" + skupina + "“), bez platby." +
        (mail.ok ? "" : " E-mail sa NEPODARILO odoslať: " + mail.error), kto);
      results.push(Object.assign(verejne(p), {
        code, stav: mail.ok ? "odoslane" : "kod-bez-emailu", chyba: mail.error,
      }));
    } catch (err) {
      console.error("Hromadné darovanie zlyhalo pre", p.email, err);
      results.push(Object.assign(verejne(p), { stav: "chyba", chyba: String((err && err.message) || err).slice(0, 200) }));
    }
    // Šetrne k poštovému serveru: 40 e-mailov naraz by mohol vyhodnotiť
    // ako rozosielanie nevyžiadanej pošty.
    await new Promise((r) => setTimeout(r, 1200));
  }

  const odoslane = results.filter((r) => r.stav === "odoslane").length;
  const bezEmailu = results.filter((r) => r.stav === "kod-bez-emailu").length;
  await db.collection("activityLog").add({
    type: "order",
    note: "Hromadne darované kódy („" + skupina + "“) pre kurz " + workshopTitle + ": " +
      odoslane + " odoslaných" + (bezEmailu ? ", " + bezEmailu + " kódov bez doručeného e-mailu" : "") +
      ", " + (results.length - odoslane - bezEmailu) + " preskočených.",
    by: kto,
    createdAt: FieldValue.serverTimestamp(),
  });

  return { results, platnostDo };
});
