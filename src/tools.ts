import { xeroGet, xeroPost, xeroPut } from './xero';
import {
  sanitizeContactList,
  sanitizeContact,
  sanitizeAccountList,
  sanitizeInvoiceList,
  sanitizeInvoice,
  sanitizeBankTransactionList,
  sanitizeBankTransaction,
  sanitizePayment,
  sanitizeOrganisation,
  sanitizeReport,
} from './sanitize';
import { safeUuid, safeUuidOptional } from './security';
import type { Env } from './types';

// ── Tool definitions ───────────────────────────────────────────────────────────

export const TOOLS = [
  {
    name: 'get_organisation',
    description: 'Get details about the connected Xero organisation (name, currency, tax number, financial year end).',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_contacts',
    description: 'List contacts (customers and suppliers) in Xero. Optionally filter by name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Filter contacts whose name contains this string.' },
        page: { type: 'number', description: 'Page number (100 contacts per page). Defaults to 1.' },
      },
    },
  },
  {
    name: 'get_contact',
    description: 'Get full details for a single Xero contact by their ID.',
    inputSchema: {
      type: 'object',
      properties: {
        contact_id: { type: 'string', description: 'The Xero ContactID (UUID).' },
      },
      required: ['contact_id'],
    },
  },
  {
    name: 'create_contact',
    description: 'Create a new contact in Xero.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Contact display name (required).' },
        email: { type: 'string', description: 'Email address.' },
        phone: { type: 'string', description: 'Phone number.' },
        account_number: { type: 'string', description: 'Your internal account/reference number for this contact.' },
        is_customer: { type: 'boolean', description: 'Mark as a customer. Defaults to true.' },
        is_supplier: { type: 'boolean', description: 'Mark as a supplier.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'list_accounts',
    description: 'List the chart of accounts in Xero. Optionally filter by account type.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: 'Filter by account type. E.g. REVENUE, EXPENSE, ASSET, LIABILITY, EQUITY, BANK.',
        },
      },
    },
  },
  {
    name: 'list_invoices',
    description: 'List invoices (ACCREC) or bills (ACCPAY) in Xero.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['ACCREC', 'ACCPAY'],
          description: 'ACCREC = invoices (money owed to you), ACCPAY = bills (money you owe). Defaults to ACCREC.',
        },
        status: {
          type: 'string',
          enum: ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED'],
          description: 'Filter by invoice status.',
        },
        contact_id: { type: 'string', description: 'Filter by ContactID.' },
        page: { type: 'number', description: 'Page number (100 per page). Defaults to 1.' },
      },
    },
  },
  {
    name: 'get_invoice',
    description: 'Get full details for a single invoice or bill by its ID.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'The Xero InvoiceID (UUID).' },
      },
      required: ['invoice_id'],
    },
  },
  {
    name: 'create_invoice',
    description: 'Create a new invoice (ACCREC) or bill (ACCPAY) in Xero.',
    inputSchema: {
      type: 'object',
      properties: {
        contact_id: { type: 'string', description: 'ContactID of the customer or supplier.' },
        type: {
          type: 'string',
          enum: ['ACCREC', 'ACCPAY'],
          description: 'ACCREC = invoice, ACCPAY = bill. Defaults to ACCREC.',
        },
        line_items: {
          type: 'array',
          description: 'Line items on the invoice.',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              quantity: { type: 'number' },
              unit_amount: {
                type: 'number',
                description:
                  'Price per unit. Tax-exclusive when line_amount_types is "Exclusive" (default), tax-inclusive when "Inclusive".',
              },
              account_code: { type: 'string', description: 'Chart of accounts code, e.g. "200".' },
              tax_type: { type: 'string', description: 'Tax type, e.g. OUTPUT2, INPUT2, NONE.' },
            },
            required: ['description', 'unit_amount'],
          },
        },
        line_amount_types: {
          type: 'string',
          enum: ['Exclusive', 'Inclusive', 'NoTax'],
          description:
            'How unit_amount values are interpreted: Exclusive (default, GST added on top), Inclusive (GST already in price — common for NZ retail), or NoTax.',
        },
        date: { type: 'string', description: 'Invoice date in YYYY-MM-DD format. Defaults to today.' },
        due_date: { type: 'string', description: 'Due date in YYYY-MM-DD format.' },
        invoice_number: { type: 'string', description: 'Your invoice number/reference.' },
        reference: { type: 'string', description: 'Purchase order or reference number.' },
        status: {
          type: 'string',
          enum: ['DRAFT', 'AUTHORISED'],
          description: 'Save as DRAFT or AUTHORISED. Defaults to DRAFT.',
        },
      },
      required: ['contact_id', 'line_items'],
    },
  },
  {
    name: 'update_invoice',
    description:
      'Update an existing invoice. Most common use: promote DRAFT → AUTHORISED so the invoice becomes "real" and can be emailed/paid. Also used to void, change due date, or modify line items. AUTHORISED and PAID invoices have limited editability — most fields can only be changed while DRAFT.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'The Xero InvoiceID to update.' },
        status: {
          type: 'string',
          enum: ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'VOIDED', 'DELETED'],
          description:
            'New status. DRAFT→AUTHORISED makes the invoice real (required before email_invoice). VOIDED cancels an AUTHORISED invoice. DELETED is for drafts only.',
        },
        reference: { type: 'string', description: 'Reference / PO number.' },
        date: { type: 'string', description: 'Invoice date in YYYY-MM-DD.' },
        due_date: { type: 'string', description: 'Due date in YYYY-MM-DD.' },
        invoice_number: { type: 'string', description: 'Your invoice number.' },
        line_items: {
          type: 'array',
          description: 'Replaces line items if provided. Omit to leave unchanged.',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              quantity: { type: 'number' },
              unit_amount: { type: 'number' },
              account_code: { type: 'string' },
              tax_type: { type: 'string' },
            },
            required: ['description', 'unit_amount'],
          },
        },
        line_amount_types: {
          type: 'string',
          enum: ['Exclusive', 'Inclusive', 'NoTax'],
          description: 'Only applies when line_items is also being updated.',
        },
      },
      required: ['invoice_id'],
    },
  },
  {
    name: 'email_invoice',
    description:
      'Email an invoice to its contact using the email address on file and Xero\'s default invoice email template (configured under Settings → Invoice Settings → Email Settings in the Xero web UI). The invoice must be AUTHORISED — drafts cannot be emailed. Requires the contact to have an EmailAddress.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'The Xero InvoiceID to email.' },
      },
      required: ['invoice_id'],
    },
  },
  {
    name: 'create_payment',
    description:
      'Record a payment received against an invoice. Marks the invoice as PAID (or partially paid) and posts the amount to the specified bank account. Use this when a customer payment lands so the invoice closes out and the bank line auto-matches in Xero\'s reconciliation queue.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'The Xero InvoiceID this payment is for.' },
        amount: { type: 'number', description: 'Payment amount.' },
        account_id: { type: 'string', description: 'Xero AccountID of the bank account that received the payment.' },
        account_code: { type: 'string', description: 'Alternatively, the bank account Code (e.g. "090"). Use list_accounts type=BANK to find it.' },
        date: { type: 'string', description: 'Payment date YYYY-MM-DD. Defaults to today.' },
        reference: { type: 'string', description: 'Optional reference (e.g. the bank statement description).' },
      },
      required: ['invoice_id', 'amount'],
    },
  },
  {
    name: 'create_bank_transaction',
    description:
      'Record a Spend Money (money out) or Receive Money (money in, not invoice-linked) transaction in a Xero bank account. Pre-creating these means Xero auto-suggests the match when the actual bank feed line arrives, turning reconciliation into one click. Defaults to GST-inclusive — appropriate for NZ retail purchases where the amount you see on the bank statement already includes GST.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['SPEND', 'RECEIVE'],
          description: 'SPEND = money out (an expense), RECEIVE = money in not tied to an invoice.',
        },
        contact_id: { type: 'string', description: 'ContactID of the supplier or payer.' },
        contact_name: { type: 'string', description: 'Alternatively, contact name. Xero auto-creates the contact if it does not exist.' },
        bank_account_id: { type: 'string', description: 'Xero AccountID of the bank account.' },
        bank_account_code: { type: 'string', description: 'Alternatively, the bank account Code (e.g. "090").' },
        line_items: {
          type: 'array',
          description: 'What the money was for. Each line needs an account_code (the expense or revenue account it codes to).',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              quantity: { type: 'number', description: 'Defaults to 1.' },
              unit_amount: { type: 'number' },
              account_code: { type: 'string', description: 'Expense or revenue account code, e.g. "412" for Software Subscriptions.' },
              tax_type: { type: 'string', description: 'Tax type. NZ common: INPUT2 (15% GST input on purchases), OUTPUT2 (15% GST output on sales), NONE.' },
            },
            required: ['description', 'unit_amount', 'account_code'],
          },
        },
        line_amount_types: {
          type: 'string',
          enum: ['Exclusive', 'Inclusive', 'NoTax'],
          description: 'How unit_amount is interpreted. Defaults to Inclusive (matches the GST-inclusive total you see on a bank statement).',
        },
        date: { type: 'string', description: 'Transaction date YYYY-MM-DD. Defaults to today.' },
        reference: { type: 'string', description: 'Reference (e.g. supplier invoice number).' },
        is_reconciled: { type: 'boolean', description: 'Mark as already reconciled. Defaults to false.' },
      },
      required: ['type', 'line_items'],
    },
  },
  {
    name: 'list_bank_transactions',
    description: 'List bank transactions in Xero.',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'number', description: 'Page number (100 per page). Defaults to 1.' },
      },
    },
  },
  {
    name: 'get_profit_and_loss',
    description: 'Get the Profit & Loss report for a date range.',
    inputSchema: {
      type: 'object',
      properties: {
        from_date: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
        to_date: { type: 'string', description: 'End date in YYYY-MM-DD format.' },
      },
    },
  },
  {
    name: 'get_balance_sheet',
    description: 'Get the Balance Sheet report as of a specific date.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Report date in YYYY-MM-DD format. Defaults to today.' },
      },
    },
  },
];

// ── Tool args type ─────────────────────────────────────────────────────────────

export type ToolArgs = Record<string, unknown>;

// ── Tool dispatcher ────────────────────────────────────────────────────────────

export async function callTool(name: string, args: ToolArgs, env: Env): Promise<string> {
  switch (name) {
    case 'get_organisation':      return getOrganisation(env);
    case 'list_contacts':         return listContacts(args, env);
    case 'get_contact':           return getContact(args, env);
    case 'create_contact':        return createContact(args, env);
    case 'list_accounts':         return listAccounts(args, env);
    case 'list_invoices':         return listInvoices(args, env);
    case 'get_invoice':           return getInvoice(args, env);
    case 'create_invoice':        return createInvoice(args, env);
    case 'update_invoice':        return updateInvoice(args, env);
    case 'email_invoice':         return emailInvoice(args, env);
    case 'create_payment':        return createPayment(args, env);
    case 'create_bank_transaction': return createBankTransaction(args, env);
    case 'list_bank_transactions': return listBankTransactions(args, env);
    case 'get_profit_and_loss':   return getProfitAndLoss(args, env);
    case 'get_balance_sheet':     return getBalanceSheet(args, env);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ── Implementations ────────────────────────────────────────────────────────────

async function getOrganisation(env: Env): Promise<string> {
  const data = await xeroGet('/Organisations', env) as { Organisations?: unknown[] };
  const org = data.Organisations?.[0];
  if (!org) return 'No organisation found.';
  return JSON.stringify(sanitizeOrganisation(org), null, 2);
}

async function listContacts(args: ToolArgs, env: Env): Promise<string> {
  const params: Record<string, string> = {
    page: String(args.page ?? 1),
  };
  if (args.name) params['where'] = `Name.Contains("${String(args.name).replace(/"/g, '')}")`;

  const data = await xeroGet('/Contacts', env, params) as { Contacts?: unknown[] };
  const contacts = data.Contacts ?? [];
  if (!contacts.length) return 'No contacts found.';
  return JSON.stringify(sanitizeContactList(contacts), null, 2);
}

async function getContact(args: ToolArgs, env: Env): Promise<string> {
  const contactId = safeUuid(args.contact_id, 'contact_id');
  const data = await xeroGet(`/Contacts/${contactId}`, env) as { Contacts?: unknown[] };
  const contact = data.Contacts?.[0];
  if (!contact) return 'Contact not found.';
  return JSON.stringify(sanitizeContact(contact), null, 2);
}

async function createContact(args: ToolArgs, env: Env): Promise<string> {
  if (!args.name) throw new Error('name is required');

  const payload: Record<string, unknown> = {
    Name: String(args.name),
    IsCustomer: args.is_customer !== false,
    IsSupplier: args.is_supplier ?? false,
  };

  if (args.email) {
    payload['EmailAddress'] = String(args.email);
  }
  if (args.phone) {
    payload['Phones'] = [{ PhoneType: 'DEFAULT', PhoneNumber: String(args.phone) }];
  }
  if (args.account_number) {
    payload['AccountNumber'] = String(args.account_number);
  }

  const data = await xeroPost('/Contacts', env, { Contacts: [payload] }) as { Contacts?: unknown[] };
  const contact = data.Contacts?.[0];
  if (!contact) return 'Contact created but no data returned.';
  return `Contact created:\n${JSON.stringify(sanitizeContact(contact), null, 2)}`;
}

async function listAccounts(args: ToolArgs, env: Env): Promise<string> {
  const params: Record<string, string> = {};
  if (args.type) params['where'] = `Type=="${String(args.type).toUpperCase()}"`;

  const data = await xeroGet('/Accounts', env, params) as { Accounts?: unknown[] };
  const accounts = data.Accounts ?? [];
  if (!accounts.length) return 'No accounts found.';
  return JSON.stringify(sanitizeAccountList(accounts), null, 2);
}

// Whitelisted enum values for where-clause interpolation. Anything not on
// these lists is rejected before being concatenated into the query.
const VALID_INVOICE_TYPES = ['ACCREC', 'ACCPAY'] as const;
const VALID_INVOICE_STATUSES = ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED', 'DELETED'] as const;

function validateEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fieldName: string
): T {
  const s = String(value);
  if (!(allowed as readonly string[]).includes(s)) {
    throw new Error(`Invalid ${fieldName}: must be one of ${allowed.join(', ')}.`);
  }
  return s as T;
}

async function listInvoices(args: ToolArgs, env: Env): Promise<string> {
  const type = args.type === undefined
    ? 'ACCREC'
    : validateEnum(args.type, VALID_INVOICE_TYPES, 'type');

  const params: Record<string, string> = {
    page: String(args.page ?? 1),
  };

  const whereParts: string[] = [`Type=="${type}"`];
  if (args.status) {
    const status = validateEnum(args.status, VALID_INVOICE_STATUSES, 'status');
    whereParts.push(`Status=="${status}"`);
  }
  if (args.contact_id) {
    const contactId = safeUuid(args.contact_id, 'contact_id');
    whereParts.push(`Contact.ContactID=Guid("${contactId}")`);
  }
  params['where'] = whereParts.join('&&');

  const data = await xeroGet('/Invoices', env, params) as { Invoices?: unknown[] };
  const invoices = data.Invoices ?? [];
  if (!invoices.length) return 'No invoices found.';
  return JSON.stringify(sanitizeInvoiceList(invoices), null, 2);
}

async function getInvoice(args: ToolArgs, env: Env): Promise<string> {
  const invoiceId = safeUuid(args.invoice_id, 'invoice_id');
  const data = await xeroGet(`/Invoices/${invoiceId}`, env) as { Invoices?: unknown[] };
  const invoice = data.Invoices?.[0];
  if (!invoice) return 'Invoice not found.';
  return JSON.stringify(sanitizeInvoice(invoice), null, 2);
}

// Xero's API is case-sensitive on this enum. Valid values are PascalCase only —
// uppercase variants like "EXCLUSIVE" trigger: "EXCLUSIVE is not a valid value for LineAmountTypes".
const VALID_LINE_AMOUNT_TYPES = ['Exclusive', 'Inclusive', 'NoTax'] as const;
type LineAmountType = (typeof VALID_LINE_AMOUNT_TYPES)[number];

function normaliseLineAmountTypes(
  input: unknown,
  defaultValue: LineAmountType = 'Exclusive'
): LineAmountType {
  if (input === undefined || input === null || input === '') return defaultValue;
  const raw = String(input).trim();
  // Case-insensitive match against the canonical PascalCase values.
  const match = VALID_LINE_AMOUNT_TYPES.find(v => v.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw new Error(
      `Invalid line_amount_types: "${raw}". Must be one of: ${VALID_LINE_AMOUNT_TYPES.join(', ')}.`
    );
  }
  return match;
}

// Helper: today's date in YYYY-MM-DD (UTC) — for default Date fields on payments / bank txns.
function today(): string {
  return new Date().toISOString().split('T')[0]!;
}

// Helper: build a contact ref from either ContactID or Name.
function contactRef(args: { contact_id?: unknown; contact_name?: unknown }): Record<string, string> {
  if (args.contact_id) return { ContactID: String(args.contact_id) };
  if (args.contact_name) return { Name: String(args.contact_name) };
  throw new Error('Either contact_id or contact_name is required');
}

// Helper: build an account ref from either AccountID or Code.
function accountRef(
  args: { account_id?: unknown; account_code?: unknown },
  fieldName = 'account'
): Record<string, string> {
  if (args.account_id) return { AccountID: String(args.account_id) };
  if (args.account_code) return { Code: String(args.account_code) };
  throw new Error(`Either ${fieldName}_id or ${fieldName}_code is required`);
}

async function createInvoice(args: ToolArgs, env: Env): Promise<string> {
  const contactId = safeUuid(args.contact_id, 'contact_id');
  if (!Array.isArray(args.line_items) || args.line_items.length === 0) {
    throw new Error('line_items must be a non-empty array');
  }

  const type = args.type === undefined
    ? 'ACCREC'
    : validateEnum(args.type, VALID_INVOICE_TYPES, 'type');
  const status = args.status === undefined
    ? 'DRAFT'
    : validateEnum(args.status, ['DRAFT', 'AUTHORISED'] as const, 'status');

  const lineItems = (args.line_items as Array<Record<string, unknown>>).map(item => {
    const li: Record<string, unknown> = {
      Description: String(item['description'] ?? ''),
      UnitAmount: Number(item['unit_amount'] ?? 0),
    };
    if (item['quantity'] !== undefined) li['Quantity'] = Number(item['quantity']);
    if (item['account_code']) li['AccountCode'] = String(item['account_code']);
    if (item['tax_type']) li['TaxType'] = String(item['tax_type']);
    return li;
  });

  const payload: Record<string, unknown> = {
    Type: type,
    Contact: { ContactID: contactId },
    LineItems: lineItems,
    Status: status,
    LineAmountTypes: normaliseLineAmountTypes(args.line_amount_types),
  };

  if (args.date) payload['Date'] = String(args.date);
  if (args.due_date) payload['DueDate'] = String(args.due_date);
  if (args.invoice_number) payload['InvoiceNumber'] = String(args.invoice_number);
  if (args.reference) payload['Reference'] = String(args.reference);

  const data = await xeroPost('/Invoices', env, { Invoices: [payload] }) as { Invoices?: unknown[] };
  const invoice = data.Invoices?.[0];
  if (!invoice) return 'Invoice created but no data returned.';
  return `Invoice created:\n${JSON.stringify(sanitizeInvoice(invoice), null, 2)}`;
}

// Maps the create_invoice/update_invoice line-item schema to Xero's PascalCase shape.
function mapLineItem(item: Record<string, unknown>): Record<string, unknown> {
  const li: Record<string, unknown> = {
    Description: String(item['description'] ?? ''),
    UnitAmount: Number(item['unit_amount'] ?? 0),
  };
  if (item['quantity'] !== undefined) li['Quantity'] = Number(item['quantity']);
  if (item['account_code']) li['AccountCode'] = String(item['account_code']);
  if (item['tax_type']) li['TaxType'] = String(item['tax_type']);
  return li;
}

async function updateInvoice(args: ToolArgs, env: Env): Promise<string> {
  const invoiceId = safeUuid(args.invoice_id, 'invoice_id');

  const payload: Record<string, unknown> = {};
  if (args.status) {
    payload['Status'] = validateEnum(args.status, VALID_INVOICE_STATUSES, 'status');
  }
  if (args.reference !== undefined) payload['Reference'] = String(args.reference);
  if (args.date) payload['Date'] = String(args.date);
  if (args.due_date) payload['DueDate'] = String(args.due_date);
  if (args.invoice_number) payload['InvoiceNumber'] = String(args.invoice_number);

  if (Array.isArray(args.line_items)) {
    if (args.line_items.length === 0) {
      throw new Error('line_items must be non-empty when provided');
    }
    payload['LineItems'] = (args.line_items as Array<Record<string, unknown>>).map(mapLineItem);
    // LineAmountTypes only meaningful when line items are being replaced.
    if (args.line_amount_types !== undefined) {
      payload['LineAmountTypes'] = normaliseLineAmountTypes(args.line_amount_types);
    }
  } else if (args.line_amount_types !== undefined) {
    throw new Error('line_amount_types can only be set when line_items are also being updated');
  }

  if (Object.keys(payload).length === 0) {
    throw new Error('No fields provided to update');
  }

  const data = await xeroPost(
    `/Invoices/${invoiceId}`,
    env,
    { Invoices: [payload] }
  ) as { Invoices?: unknown[] };
  const invoice = data.Invoices?.[0];
  if (!invoice) return 'Invoice updated but no data returned.';
  return `Invoice updated:\n${JSON.stringify(sanitizeInvoice(invoice), null, 2)}`;
}

async function emailInvoice(args: ToolArgs, env: Env): Promise<string> {
  const invoiceId = safeUuid(args.invoice_id, 'invoice_id');
  // Xero returns 204 No Content on success — xeroRequest handles that.
  await xeroPost(`/Invoices/${invoiceId}/Email`, env, {});
  return `Invoice ${invoiceId} sent. Xero used the contact's email address on file and the default invoice email template.`;
}

async function createPayment(args: ToolArgs, env: Env): Promise<string> {
  const invoiceId = safeUuid(args.invoice_id, 'invoice_id');
  if (typeof args.amount !== 'number' || !Number.isFinite(args.amount) || args.amount <= 0) {
    throw new Error('amount must be a positive number');
  }
  // account_id is optional UUID; account_code is a free string code (e.g. "090").
  // accountRef() picks one — we just validate the UUID variant if provided.
  if (args.account_id !== undefined) {
    safeUuid(args.account_id, 'account_id');
  }

  const payment: Record<string, unknown> = {
    Invoice: { InvoiceID: invoiceId },
    Account: accountRef(args, 'account'),
    Date: args.date ? String(args.date) : today(),
    Amount: args.amount,
  };
  if (args.reference) payment['Reference'] = String(args.reference);

  const data = await xeroPut('/Payments', env, { Payments: [payment] }) as { Payments?: unknown[] };
  const created = data.Payments?.[0];
  if (!created) return 'Payment created but no data returned.';
  return `Payment recorded:\n${JSON.stringify(sanitizePayment(created), null, 2)}`;
}

async function createBankTransaction(args: ToolArgs, env: Env): Promise<string> {
  if (!args.type) throw new Error('type is required');
  const type = validateEnum(String(args.type).toUpperCase(), ['SPEND', 'RECEIVE'] as const, 'type');
  if (!Array.isArray(args.line_items) || args.line_items.length === 0) {
    throw new Error('line_items must be a non-empty array');
  }
  // Validate optional UUID inputs; contact_name and bank_account_code are free strings.
  if (args.contact_id !== undefined) safeUuid(args.contact_id, 'contact_id');
  if (args.bank_account_id !== undefined) safeUuid(args.bank_account_id, 'bank_account_id');

  const lineItems = (args.line_items as Array<Record<string, unknown>>).map(item => {
    if (!item['account_code']) {
      throw new Error('Each line item requires an account_code');
    }
    return mapLineItem(item);
  });

  const payload: Record<string, unknown> = {
    Type: type,
    Contact: contactRef(args),
    BankAccount: accountRef(
      { account_id: args.bank_account_id, account_code: args.bank_account_code },
      'bank_account'
    ),
    LineItems: lineItems,
    // Bank txns map to what arrives on a bank statement, which is GST-inclusive in NZ retail.
    LineAmountTypes: normaliseLineAmountTypes(args.line_amount_types, 'Inclusive'),
    Date: args.date ? String(args.date) : today(),
  };
  if (args.reference) payload['Reference'] = String(args.reference);
  if (args.is_reconciled === true) payload['IsReconciled'] = true;

  const data = await xeroPut(
    '/BankTransactions',
    env,
    { BankTransactions: [payload] }
  ) as { BankTransactions?: unknown[] };
  const created = data.BankTransactions?.[0];
  if (!created) return 'Bank transaction created but no data returned.';
  return `Bank transaction recorded:\n${JSON.stringify(sanitizeBankTransaction(created), null, 2)}`;
}

async function listBankTransactions(args: ToolArgs, env: Env): Promise<string> {
  const params: Record<string, string> = {
    page: String(args.page ?? 1),
  };

  const data = await xeroGet('/BankTransactions', env, params) as { BankTransactions?: unknown[] };
  const txns = data.BankTransactions ?? [];
  if (!txns.length) return 'No bank transactions found.';
  return JSON.stringify(sanitizeBankTransactionList(txns), null, 2);
}

async function getProfitAndLoss(args: ToolArgs, env: Env): Promise<string> {
  const params: Record<string, string> = {};
  if (args.from_date) params['fromDate'] = String(args.from_date);
  if (args.to_date) params['toDate'] = String(args.to_date);

  const data = await xeroGet('/Reports/ProfitAndLoss', env, params);
  return sanitizeReport(data);
}

async function getBalanceSheet(args: ToolArgs, env: Env): Promise<string> {
  const params: Record<string, string> = {};
  if (args.date) params['date'] = String(args.date);

  const data = await xeroGet('/Reports/BalanceSheet', env, params);
  return sanitizeReport(data);
}
