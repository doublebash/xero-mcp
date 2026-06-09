// ── Contacts ───────────────────────────────────────────────────────────────────

interface RawContact {
  ContactID?: string;
  Name?: string;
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

interface RawLineItem {
  Description?: string;
  Quantity?: number;
  UnitAmount?: number;
  AccountCode?: string;
  TaxType?: string;
  LineAmount?: number;
}

interface RawInvoice {
  InvoiceID?: string;
  InvoiceNumber?: string;
  Type?: string;
  Status?: string;
  Contact?: { ContactID?: string; Name?: string };
  Date?: string;
  DueDate?: string;
  SubTotal?: number;
  TotalTax?: number;
  Total?: number;
  AmountDue?: number;
  AmountPaid?: number;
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
    total: inv.Total ?? null,
    amountDue: inv.AmountDue ?? null,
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
    subTotal: i.SubTotal ?? null,
    totalTax: i.TotalTax ?? null,
    total: i.Total ?? null,
    amountDue: i.AmountDue ?? null,
    amountPaid: i.AmountPaid ?? null,
    lineItems: i.LineItems?.map(l => ({
      description: l.Description ?? null,
      quantity: l.Quantity ?? null,
      unitAmount: l.UnitAmount ?? null,
      accountCode: l.AccountCode ?? null,
      lineAmount: l.LineAmount ?? null,
    })) ?? [],
  };
}

// ── Bank Transactions ──────────────────────────────────────────────────────────

interface RawBankTransaction {
  BankTransactionID?: string;
  Type?: string;
  Status?: string;
  Contact?: { Name?: string };
  Date?: string;
  Total?: number;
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
    total: t.Total ?? null,
    isReconciled: t.IsReconciled ?? false,
    reference: t.Reference ?? null,
    bankAccount: t.BankAccount?.Name ?? null,
  }));
}

interface RawBankTransactionDetail extends RawBankTransaction {
  Contact?: { ContactID?: string; Name?: string };
  BankAccount?: { AccountID?: string; Code?: string; Name?: string };
  SubTotal?: number;
  TotalTax?: number;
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
    subTotal: txn.SubTotal ?? null,
    totalTax: txn.TotalTax ?? null,
    total: txn.Total ?? null,
    isReconciled: txn.IsReconciled ?? false,
    lineItems: txn.LineItems?.map(l => ({
      description: l.Description ?? null,
      quantity: l.Quantity ?? null,
      unitAmount: l.UnitAmount ?? null,
      accountCode: l.AccountCode ?? null,
      taxType: l.TaxType ?? null,
      lineAmount: l.LineAmount ?? null,
    })) ?? [],
  };
}

// ── Payments ───────────────────────────────────────────────────────────────────

interface RawPayment {
  PaymentID?: string;
  Date?: string;
  Amount?: number;
  Reference?: string;
  Status?: string;
  PaymentType?: string;
  IsReconciled?: boolean;
  CurrencyRate?: number;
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
    amount: pay.Amount ?? null,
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

function formatReportRows(rows: ReportRow[], indent = 0): string {
  const lines: string[] = [];
  const pad = '  '.repeat(indent);

  for (const row of rows) {
    if (row.RowType === 'Header' && row.Cells) {
      lines.push(pad + row.Cells.map(c => String(c.Value ?? '').padEnd(30)).join(''));
      lines.push(pad + '-'.repeat(60));
    } else if (row.RowType === 'Section') {
      if (row.Title) lines.push(`\n${pad}${row.Title}`);
      if (row.Rows) lines.push(...formatReportRows(row.Rows, indent + 1));
    } else if (row.RowType === 'Row' && row.Cells) {
      const cells = row.Cells.map(c => String(c.Value ?? '').padEnd(30));
      lines.push(pad + cells.join(''));
    } else if (row.RowType === 'SummaryRow' && row.Cells) {
      lines.push(pad + '-'.repeat(60));
      const cells = row.Cells.map(c => String(c.Value ?? '').padEnd(30));
      lines.push(pad + cells.join(''));
    }
  }

  return lines.join('\n');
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

// Xero dates come as "/Date(1234567890000+0000)/" — convert to ISO string
function parseXeroDate(xeroDate: string): string {
  const match = xeroDate.match(/\/Date\((-?\d+)/);
  if (!match || match[1] === undefined) return xeroDate;
  const ms = parseInt(match[1], 10);
  if (!Number.isFinite(ms)) return xeroDate;
  const iso = new Date(ms).toISOString().split('T')[0];
  return iso ?? xeroDate;
}
