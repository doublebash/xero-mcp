import { ToolError } from "@bashco/mcp-toolkit";

// ── Numeric coercion ───────────────────────────────────────────────────────────
//
// Every sanitizer casts an unvalidated Xero response straight to its Raw interface, so
// a field that Xero renames or retypes would previously fall through `?? null` and be
// reported as "no value". For an accounting tool that is the worst failure mode there
// is: Claude confidently tells you an invoice total is null (or zero) when the money is
// genuinely there. `money()` closes that path — absent stays null, numeric strings are
// normalised, and anything else raises instead of quietly reporting a wrong figure.

function money(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ToolError({
        userMessage: `Xero returned a non-finite value for ${field}. Refusing to report a figure that may be wrong.`,
        internalMessage: `sanitize: non-finite number for ${field}: ${String(value)}`,
        status: 502,
      });
    }
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new ToolError({
    userMessage: `Xero returned an unexpected value for ${field}. Refusing to report a figure that may be wrong.`,
    internalMessage: `sanitize: expected number for ${field}, got ${typeof value}: ${JSON.stringify(value)}`,
    status: 502,
  });
}

// ── Contacts ───────────────────────────────────────────────────────────────────

interface RawContact {
  ContactID?: string;
  Name?: string;
  FirstName?: string;
  LastName?: string;
  EmailAddress?: string;
  Phones?: Array<{ PhoneType?: string; PhoneNumber?: string }>;
  AccountNumber?: string;
  IsSupplier?: boolean;
  IsCustomer?: boolean;
  ContactStatus?: string;
  TaxNumber?: string;
  Addresses?: Array<{
    AddressType?: string;
    AddressLine1?: string;
    AddressLine2?: string;
    AddressLine3?: string;
    City?: string;
    Region?: string;
    PostalCode?: string;
    Country?: string;
  }>;
}

export function sanitizeContactList(items: unknown[]): unknown[] {
  return (items as RawContact[]).map(c => ({
    id: c.ContactID,
    name: c.Name,
    email: c.EmailAddress ?? null,
    phone: c.Phones?.find(p => p.PhoneType === 'DEFAULT')?.PhoneNumber ?? c.Phones?.[0]?.PhoneNumber ?? null,
    accountNumber: c.AccountNumber ?? null,
    isCustomer: c.IsCustomer ?? false,
    isSupplier: c.IsSupplier ?? false,
    status: c.ContactStatus,
  }));
}

export function sanitizeContact(c: unknown): unknown {
  const contact = c as RawContact;
  return {
    id: contact.ContactID,
    name: contact.Name,
    firstName: contact.FirstName ?? null,
    lastName: contact.LastName ?? null,
    email: contact.EmailAddress ?? null,
    phones: contact.Phones?.filter(p => p.PhoneNumber).map(p => ({
      type: p.PhoneType,
      number: p.PhoneNumber,
    })) ?? [],
    accountNumber: contact.AccountNumber ?? null,
    taxNumber: contact.TaxNumber ?? null,
    isCustomer: contact.IsCustomer ?? false,
    isSupplier: contact.IsSupplier ?? false,
    status: contact.ContactStatus,
    addresses: contact.Addresses?.map(a => ({
      type: a.AddressType,
      line1: a.AddressLine1 ?? null,
      line2: a.AddressLine2 ?? null,
      line3: a.AddressLine3 ?? null,
      city: a.City ?? null,
      region: a.Region ?? null,
      postcode: a.PostalCode ?? null,
      country: a.Country ?? null,
    })) ?? [],
  };
}

// ── Accounts ───────────────────────────────────────────────────────────────────

interface RawAccount {
  AccountID?: string;
  Code?: string;
  Name?: string;
  Type?: string;
  TaxType?: string;
  Description?: string;
  Status?: string;
  SystemAccount?: string;
}

export function sanitizeAccountList(items: unknown[]): unknown[] {
  return (items as RawAccount[]).map(a => ({
    id: a.AccountID,
    code: a.Code ?? null,
    name: a.Name,
    type: a.Type,
    taxType: a.TaxType ?? null,
    description: a.Description ?? null,
    status: a.Status,
    isSystem: !!a.SystemAccount,
  }));
}

// ── Invoices ───────────────────────────────────────────────────────────────────

// Money-bearing fields are typed `unknown` on purpose: they come off an unvalidated
// upstream response and must go through `money()` rather than being trusted as numbers.
interface RawLineItem {
  Description?: string;
  Quantity?: unknown;
  UnitAmount?: unknown;
  AccountCode?: string;
  TaxType?: string;
  LineAmount?: unknown;
}

interface RawInvoice {
  InvoiceID?: string;
  InvoiceNumber?: string;
  Type?: string;
  Status?: string;
  Contact?: { ContactID?: string; Name?: string };
  Date?: string;
  DueDate?: string;
  SubTotal?: unknown;
  TotalTax?: unknown;
  Total?: unknown;
  AmountDue?: unknown;
  AmountPaid?: unknown;
  CurrencyCode?: string;
  Reference?: string;
  LineItems?: RawLineItem[];
}

export function sanitizeInvoiceList(items: unknown[]): unknown[] {
  return (items as RawInvoice[]).map(inv => ({
    id: inv.InvoiceID,
    number: inv.InvoiceNumber ?? null,
    type: inv.Type,
    status: inv.Status,
    contact: inv.Contact?.Name ?? null,
    contactId: inv.Contact?.ContactID ?? null,
    date: inv.Date ? parseXeroDate(inv.Date) : null,
    dueDate: inv.DueDate ? parseXeroDate(inv.DueDate) : null,
    total: money(inv.Total, 'Invoice.Total'),
    amountDue: money(inv.AmountDue, 'Invoice.AmountDue'),
    currency: inv.CurrencyCode ?? 'NZD',
  }));
}

export function sanitizeInvoice(inv: unknown): unknown {
  const i = inv as RawInvoice;
  return {
    id: i.InvoiceID,
    number: i.InvoiceNumber ?? null,
    type: i.Type,
    status: i.Status,
    contact: i.Contact?.Name ?? null,
    contactId: i.Contact?.ContactID ?? null,
    date: i.Date ? parseXeroDate(i.Date) : null,
    dueDate: i.DueDate ? parseXeroDate(i.DueDate) : null,
    reference: i.Reference ?? null,
    currency: i.CurrencyCode ?? 'NZD',
    subTotal: money(i.SubTotal, 'Invoice.SubTotal'),
    totalTax: money(i.TotalTax, 'Invoice.TotalTax'),
    total: money(i.Total, 'Invoice.Total'),
    amountDue: money(i.AmountDue, 'Invoice.AmountDue'),
    amountPaid: money(i.AmountPaid, 'Invoice.AmountPaid'),
    lineItems: i.LineItems?.map(l => ({
      description: l.Description ?? null,
      quantity: money(l.Quantity, 'LineItem.Quantity'),
      unitAmount: money(l.UnitAmount, 'LineItem.UnitAmount'),
      accountCode: l.AccountCode ?? null,
      lineAmount: money(l.LineAmount, 'LineItem.LineAmount'),
    })) ?? [],
  };
}

// ── Aged balances ──────────────────────────────────────────────────────────────
//
// Xero's own AgedReceivablesByContact report needs a contactId, so it can't answer
// "who owes me money?" in one call. This buckets outstanding AUTHORISED invoices by
// days past due instead. It ages today's AmountDue — it is not a historical as-at view.

const DAY_MS = 86_400_000;
const AGED_BUCKETS = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;
type AgedBucket = (typeof AGED_BUCKETS)[number];
type AgedTotals = Record<AgedBucket | 'total', number>;

function emptyAgedTotals(): AgedTotals {
  return { current: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0, total: 0 };
}

function agedBucket(daysOverdue: number): AgedBucket {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return 'days1to30';
  if (daysOverdue <= 60) return 'days31to60';
  if (daysOverdue <= 90) return 'days61to90';
  return 'over90';
}

const cents = (n: number): number => Math.round(n * 100) / 100;

function roundTotals(t: AgedTotals): AgedTotals {
  const out = emptyAgedTotals();
  for (const k of Object.keys(t) as Array<keyof AgedTotals>) out[k] = cents(t[k]);
  return out;
}

export function summariseAgedBalances(
  items: unknown[],
  today: string,
  maxOverdueListed = 25,
): {
  totalsByCurrency: Record<string, AgedTotals>;
  contacts: unknown[];
  overdueInvoices: unknown[];
} {
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const totalsByCurrency: Record<string, AgedTotals> = {};
  const byContact = new Map<
    string,
    { contact: string | null; contactId: string | null; currency: string; invoices: number; oldestOverdueDays: number; totals: AgedTotals }
  >();
  const overdue: Array<{
    id: string | undefined; number: string | null; contact: string | null;
    dueDate: string | null; daysOverdue: number; amountDue: number; currency: string;
  }> = [];

  for (const inv of items as RawInvoice[]) {
    const amountDue = money(inv.AmountDue, 'Invoice.AmountDue') ?? 0;
    if (amountDue === 0) continue;
    const currency = inv.CurrencyCode ?? 'NZD';
    const dueDate = inv.DueDate ? parseXeroDate(inv.DueDate) : null;
    const dueMs = dueDate ? Date.parse(`${dueDate}T00:00:00Z`) : NaN;
    // An invoice with no usable due date is treated as current rather than guessed at.
    const daysOverdue = Number.isFinite(dueMs) ? Math.floor((todayMs - dueMs) / DAY_MS) : 0;
    const bucket = agedBucket(daysOverdue);

    const totals = (totalsByCurrency[currency] ??= emptyAgedTotals());
    totals[bucket] += amountDue;
    totals.total += amountDue;

    const key = `${inv.Contact?.ContactID ?? inv.Contact?.Name ?? 'unknown'}|${currency}`;
    let row = byContact.get(key);
    if (!row) {
      row = {
        contact: inv.Contact?.Name ?? null,
        contactId: inv.Contact?.ContactID ?? null,
        currency,
        invoices: 0,
        oldestOverdueDays: 0,
        totals: emptyAgedTotals(),
      };
      byContact.set(key, row);
    }
    row.invoices += 1;
    row.oldestOverdueDays = Math.max(row.oldestOverdueDays, daysOverdue);
    row.totals[bucket] += amountDue;
    row.totals.total += amountDue;

    if (daysOverdue > 0) {
      overdue.push({
        id: inv.InvoiceID,
        number: inv.InvoiceNumber ?? null,
        contact: inv.Contact?.Name ?? null,
        dueDate,
        daysOverdue,
        amountDue: cents(amountDue),
        currency,
      });
    }
  }

  const contacts = [...byContact.values()]
    .sort((a, b) => b.totals.total - a.totals.total)
    .map(r => ({ ...r, totals: roundTotals(r.totals) }));
  const roundedTotals: Record<string, AgedTotals> = {};
  for (const [cur, t] of Object.entries(totalsByCurrency)) roundedTotals[cur] = roundTotals(t);

  return {
    totalsByCurrency: roundedTotals,
    contacts,
    overdueInvoices: overdue.sort((a, b) => b.daysOverdue - a.daysOverdue).slice(0, maxOverdueListed),
  };
}

// ── Bank Transactions ──────────────────────────────────────────────────────────

interface RawBankTransaction {
  BankTransactionID?: string;
  Type?: string;
  Status?: string;
  Contact?: { Name?: string };
  Date?: string;
  Total?: unknown;
  IsReconciled?: boolean;
  Reference?: string;
  BankAccount?: { Name?: string; Code?: string };
}

export function sanitizeBankTransactionList(items: unknown[]): unknown[] {
  return (items as RawBankTransaction[]).map(t => ({
    id: t.BankTransactionID,
    type: t.Type,
    status: t.Status,
    contact: t.Contact?.Name ?? null,
    date: t.Date ? parseXeroDate(t.Date) : null,
    total: money(t.Total, 'BankTransaction.Total'),
    isReconciled: t.IsReconciled ?? false,
    reference: t.Reference ?? null,
    bankAccount: t.BankAccount?.Name ?? null,
  }));
}

interface RawBankTransactionDetail extends RawBankTransaction {
  Contact?: { ContactID?: string; Name?: string };
  BankAccount?: { AccountID?: string; Code?: string; Name?: string };
  SubTotal?: unknown;
  TotalTax?: unknown;
  CurrencyCode?: string;
  LineAmountTypes?: string;
  LineItems?: RawLineItem[];
}

export function sanitizeBankTransaction(t: unknown): unknown {
  const txn = t as RawBankTransactionDetail;
  return {
    id: txn.BankTransactionID,
    type: txn.Type,
    status: txn.Status,
    contact: txn.Contact?.Name ?? null,
    contactId: txn.Contact?.ContactID ?? null,
    bankAccount: {
      id: txn.BankAccount?.AccountID ?? null,
      code: txn.BankAccount?.Code ?? null,
      name: txn.BankAccount?.Name ?? null,
    },
    date: txn.Date ? parseXeroDate(txn.Date) : null,
    reference: txn.Reference ?? null,
    currency: txn.CurrencyCode ?? 'NZD',
    lineAmountTypes: txn.LineAmountTypes ?? null,
    subTotal: money(txn.SubTotal, 'BankTransaction.SubTotal'),
    totalTax: money(txn.TotalTax, 'BankTransaction.TotalTax'),
    total: money(txn.Total, 'BankTransaction.Total'),
    isReconciled: txn.IsReconciled ?? false,
    lineItems: txn.LineItems?.map(l => ({
      description: l.Description ?? null,
      quantity: money(l.Quantity, 'LineItem.Quantity'),
      unitAmount: money(l.UnitAmount, 'LineItem.UnitAmount'),
      accountCode: l.AccountCode ?? null,
      taxType: l.TaxType ?? null,
      lineAmount: money(l.LineAmount, 'LineItem.LineAmount'),
    })) ?? [],
  };
}

// ── Payments ───────────────────────────────────────────────────────────────────

interface RawPayment {
  PaymentID?: string;
  Date?: string;
  Amount?: unknown;
  Reference?: string;
  Status?: string;
  PaymentType?: string;
  IsReconciled?: boolean;
  CurrencyRate?: unknown;
  Invoice?: { InvoiceID?: string; InvoiceNumber?: string };
  Account?: { AccountID?: string; Code?: string; Name?: string };
}

export function sanitizePayment(p: unknown): unknown {
  const pay = p as RawPayment;
  return {
    id: pay.PaymentID,
    paymentType: pay.PaymentType ?? null,
    status: pay.Status ?? null,
    date: pay.Date ? parseXeroDate(pay.Date) : null,
    amount: money(pay.Amount, 'Payment.Amount'),
    reference: pay.Reference ?? null,
    isReconciled: pay.IsReconciled ?? false,
    invoice: {
      id: pay.Invoice?.InvoiceID ?? null,
      number: pay.Invoice?.InvoiceNumber ?? null,
    },
    account: {
      id: pay.Account?.AccountID ?? null,
      code: pay.Account?.Code ?? null,
      name: pay.Account?.Name ?? null,
    },
  };
}

interface RawPaymentListItem extends RawPayment {
  Invoice?: {
    InvoiceID?: string;
    InvoiceNumber?: string;
    Type?: string;
    Contact?: { Name?: string };
  };
}

export function sanitizePaymentList(items: unknown[]): unknown[] {
  return (items as RawPaymentListItem[]).map(p => ({
    id: p.PaymentID,
    paymentType: p.PaymentType ?? null,
    status: p.Status ?? null,
    date: p.Date ? parseXeroDate(p.Date) : null,
    amount: money(p.Amount, 'Payment.Amount'),
    reference: p.Reference ?? null,
    isReconciled: p.IsReconciled ?? false,
    contact: p.Invoice?.Contact?.Name ?? null,
    invoiceId: p.Invoice?.InvoiceID ?? null,
    invoiceNumber: p.Invoice?.InvoiceNumber ?? null,
    // Xero's Payments list returns Account as { AccountID, Code } with no Name, so the
    // name-only lookup came back null on every row. Fall back to the account code.
    bankAccount: p.Account?.Name ?? p.Account?.Code ?? null,
  }));
}

// ── Credit notes / overpayments ────────────────────────────────────────────────

interface RawCreditLike {
  CreditNoteID?: string;
  OverpaymentID?: string;
  CreditNoteNumber?: string;
  Type?: string;
  Status?: string;
  Contact?: { ContactID?: string; Name?: string };
  Date?: string;
  Total?: unknown;
  RemainingCredit?: unknown;
  CurrencyCode?: string;
  Reference?: string;
}

export function sanitizeCreditNoteList(items: unknown[]): unknown[] {
  return (items as RawCreditLike[]).map(c => ({
    id: c.CreditNoteID,
    number: c.CreditNoteNumber ?? null,
    type: c.Type,
    status: c.Status,
    contact: c.Contact?.Name ?? null,
    contactId: c.Contact?.ContactID ?? null,
    date: c.Date ? parseXeroDate(c.Date) : null,
    total: money(c.Total, 'CreditNote.Total'),
    remainingCredit: money(c.RemainingCredit, 'CreditNote.RemainingCredit'),
    currency: c.CurrencyCode ?? 'NZD',
    reference: c.Reference ?? null,
  }));
}

export function sanitizeOverpaymentList(items: unknown[]): unknown[] {
  return (items as RawCreditLike[]).map(o => ({
    id: o.OverpaymentID,
    type: o.Type,
    status: o.Status,
    contact: o.Contact?.Name ?? null,
    contactId: o.Contact?.ContactID ?? null,
    date: o.Date ? parseXeroDate(o.Date) : null,
    total: money(o.Total, 'Overpayment.Total'),
    remainingCredit: money(o.RemainingCredit, 'Overpayment.RemainingCredit'),
    currency: o.CurrencyCode ?? 'NZD',
  }));
}

// ── Settings: tax rates, tracking categories ───────────────────────────────────

interface RawTaxRate {
  Name?: string;
  TaxType?: string;
  Status?: string;
  EffectiveRate?: unknown;
  CanApplyToRevenue?: boolean;
  CanApplyToExpenses?: boolean;
  CanApplyToAssets?: boolean;
  CanApplyToLiabilities?: boolean;
  CanApplyToEquity?: boolean;
}

export function sanitizeTaxRateList(items: unknown[]): unknown[] {
  return (items as RawTaxRate[]).map(t => ({
    name: t.Name ?? null,
    taxType: t.TaxType ?? null,
    status: t.Status ?? null,
    effectiveRate: money(t.EffectiveRate, 'TaxRate.EffectiveRate'),
    appliesTo: [
      t.CanApplyToRevenue ? 'revenue' : null,
      t.CanApplyToExpenses ? 'expenses' : null,
      t.CanApplyToAssets ? 'assets' : null,
      t.CanApplyToLiabilities ? 'liabilities' : null,
      t.CanApplyToEquity ? 'equity' : null,
    ].filter((v): v is string => v !== null),
  }));
}

interface RawTrackingCategory {
  TrackingCategoryID?: string;
  Name?: string;
  Status?: string;
  Options?: Array<{ TrackingOptionID?: string; Name?: string; Status?: string }>;
}

export function sanitizeTrackingCategoryList(items: unknown[]): unknown[] {
  return (items as RawTrackingCategory[]).map(c => ({
    id: c.TrackingCategoryID,
    name: c.Name ?? null,
    status: c.Status ?? null,
    options: (c.Options ?? []).map(o => ({
      id: o.TrackingOptionID,
      name: o.Name ?? null,
      status: o.Status ?? null,
    })),
  }));
}

// ── Attachments ────────────────────────────────────────────────────────────────

interface RawAttachment {
  AttachmentID?: string;
  FileName?: string;
  MimeType?: string;
  ContentLength?: unknown;
}

export function sanitizeAttachment(a: unknown): unknown {
  const att = a as RawAttachment;
  return {
    id: att.AttachmentID ?? null,
    fileName: att.FileName ?? null,
    mimeType: att.MimeType ?? null,
    bytes: money(att.ContentLength, 'Attachment.ContentLength'),
  };
}

// ── Organisation ───────────────────────────────────────────────────────────────

interface RawOrganisation {
  OrganisationID?: string;
  Name?: string;
  LegalName?: string;
  RegistrationNumber?: string;
  TaxNumber?: string;
  BaseCurrency?: string;
  CountryCode?: string;
  Timezone?: string;
  OrganisationType?: string;
  FinancialYearEndDay?: number;
  FinancialYearEndMonth?: number;
}

export function sanitizeOrganisation(org: unknown): unknown {
  const o = org as RawOrganisation;
  return {
    id: o.OrganisationID,
    name: o.Name,
    legalName: o.LegalName ?? null,
    registrationNumber: o.RegistrationNumber ?? null,
    taxNumber: o.TaxNumber ?? null,
    baseCurrency: o.BaseCurrency ?? null,
    country: o.CountryCode ?? null,
    timezone: o.Timezone ?? null,
    type: o.OrganisationType ?? null,
    financialYearEnd: o.FinancialYearEndDay && o.FinancialYearEndMonth
      ? `${o.FinancialYearEndDay}/${o.FinancialYearEndMonth}`
      : null,
  };
}

// ── Reports ────────────────────────────────────────────────────────────────────

interface ReportRow {
  RowType?: string;
  Title?: string;
  Cells?: Array<{ Value?: string | number }>;
  Rows?: ReportRow[];
}

interface RawReport {
  ReportID?: string;
  ReportName?: string;
  ReportDate?: string;
  UpdatedDateUTC?: string;
  Rows?: ReportRow[];
}

// Returns an array of lines rather than a joined string.
//
// The previous version returned a string and recursed with
// `lines.push(...formatReportRows(row.Rows, indent + 1))` — spreading a *string* pushes
// it one character at a time, so every character inside a report Section ended up on
// its own line. That mangled every P&L and Balance Sheet that had section rows, which
// is all of them. Keeping the recursion in array-space removes the trap entirely.
function collectReportRows(rows: ReportRow[], indent: number): string[] {
  const lines: string[] = [];
  const pad = '  '.repeat(indent);
  const renderCells = (cells: Array<{ Value?: string | number }>): string =>
    pad + cells.map(c => String(c.Value ?? '').padEnd(30)).join('');

  for (const row of rows) {
    if (row.RowType === 'Header' && row.Cells) {
      lines.push(renderCells(row.Cells));
      lines.push(pad + '-'.repeat(60));
    } else if (row.RowType === 'Section') {
      if (row.Title) lines.push(`\n${pad}${row.Title}`);
      if (row.Rows) lines.push(...collectReportRows(row.Rows, indent + 1));
    } else if (row.RowType === 'Row' && row.Cells) {
      lines.push(renderCells(row.Cells));
    } else if (row.RowType === 'SummaryRow' && row.Cells) {
      lines.push(pad + '-'.repeat(60));
      lines.push(renderCells(row.Cells));
    }
  }

  return lines;
}

function formatReportRows(rows: ReportRow[], indent = 0): string {
  return collectReportRows(rows, indent).join('\n');
}

export function sanitizeReport(data: unknown): string {
  const report = (data as { Reports?: RawReport[] }).Reports?.[0];
  if (!report) return 'No report data returned.';

  const lines: string[] = [
    `${report.ReportName ?? 'Report'}`,
    `As of: ${report.ReportDate ?? 'N/A'}`,
    '='.repeat(60),
  ];

  if (report.Rows) {
    lines.push(formatReportRows(report.Rows));
  }

  return lines.join('\n');
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Largest absolute epoch-ms value the ECMAScript Date type can represent. */
const MAX_TIMESTAMP_MS = 8.64e15;

// Xero dates come as "/Date(1234567890000+0000)/" — convert to ISO string
export function parseXeroDate(xeroDate: string): string {
  const match = xeroDate.match(/\/Date\((-?\d+)/);
  if (!match || match[1] === undefined) return xeroDate;
  const ms = parseInt(match[1], 10);
  // `Number.isFinite` alone is not enough: parseInt("9999999999999999999") is 1e19,
  // which is finite but outside Date's range, and `new Date(1e19).toISOString()`
  // throws RangeError. A sanitizer must degrade to the raw value, never throw and
  // take the whole tool call down with it.
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIMESTAMP_MS) return xeroDate;
  const iso = new Date(ms).toISOString().split('T')[0];
  return iso ?? xeroDate;
}
