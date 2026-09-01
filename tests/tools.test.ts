import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv, stubLimiter, throwingLimiter } from "./helpers.js";

// Hoisted so the vi.mock factory below can reference them without hitting the TDZ.
const mocks = vi.hoisted(() => ({
  xeroGet: vi.fn(),
  xeroPost: vi.fn(),
  xeroPut: vi.fn(),
}));

vi.mock("../src/xero.js", () => mocks);

const { dispatchToolCall, toolDefinitions, MUTATING_TOOLS } = await import("../src/tools.js");

const CONTACT_ID = "11111111-2222-3333-4444-555555555555";
const INVOICE_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** Captures the user-facing message of whatever a dispatch call rejects with. */
async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const err = e as { userMessage?: string; message?: string };
    return err.userMessage ?? err.message ?? "";
  }
  throw new Error("expected the dispatch to reject, but it resolved");
}

beforeEach(() => {
  mocks.xeroGet.mockReset();
  mocks.xeroPost.mockReset();
  mocks.xeroPut.mockReset();
  mocks.xeroGet.mockResolvedValue({});
  mocks.xeroPost.mockResolvedValue({});
  mocks.xeroPut.mockResolvedValue({});
});

// ── Tool surface ───────────────────────────────────────────────────────────────

describe("tool surface", () => {
  it("publishes every tool with a description and an object input schema", () => {
    expect(toolDefinitions.length).toBeGreaterThan(0);
    for (const def of toolDefinitions) {
      expect(def.name).toMatch(/^[a-z_]+$/);
      expect(def.description.length).toBeGreaterThan(20);
      expect((def.inputSchema as { type?: string }).type).toBe("object");
    }
  });

  it("rejects an unknown tool name", async () => {
    await expect(dispatchToolCall(makeEnv(), "drop_all_invoices", {})).rejects.toThrow();
  });

  it("has no duplicate account types in the list_accounts schema", () => {
    const def = toolDefinitions.find((d) => d.name === "list_accounts");
    const schema = def?.inputSchema as {
      properties?: { type?: { enum?: string[] } };
    };
    const values = schema.properties?.type?.enum ?? [];
    expect(values.length).toBeGreaterThan(0);
    expect(values.length).toBe(new Set(values).size);
  });
});

// ── Schema validation ──────────────────────────────────────────────────────────

describe("schema validation", () => {
  it("rejects a non-UUID contact_id", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "get_contact", { contact_id: "not-a-uuid" }),
    );
    expect(msg).toMatch(/UUID/i);
    expect(mocks.xeroGet).not.toHaveBeenCalled();
  });

  it("accepts a valid UUID", async () => {
    mocks.xeroGet.mockResolvedValue({ Contacts: [{ ContactID: CONTACT_ID, Name: "Acme" }] });
    await expect(
      dispatchToolCall(makeEnv(), "get_contact", { contact_id: CONTACT_ID }),
    ).resolves.toContain("Acme");
  });

  it("rejects an empty line_items array", async () => {
    await expect(
      dispatchToolCall(makeEnv(), "create_invoice", {
        contact_id: CONTACT_ID,
        line_items: [],
      }),
    ).rejects.toThrow();
  });

  it("rejects a negative payment amount", async () => {
    await expect(
      dispatchToolCall(makeEnv(), "create_payment", {
        invoice_id: INVOICE_ID,
        amount: -50,
        account_code: "090",
      }),
    ).rejects.toThrow();
    expect(mocks.xeroPut).not.toHaveBeenCalled();
  });

  it("rejects page 0", async () => {
    await expect(dispatchToolCall(makeEnv(), "list_contacts", { page: 0 })).rejects.toThrow();
  });

  describe("date validation", () => {
    it("accepts a real date", async () => {
      mocks.xeroGet.mockResolvedValue({ Reports: [{ ReportName: "P&L" }] });
      await expect(
        dispatchToolCall(makeEnv(), "get_profit_and_loss", { from_date: "2026-02-28" }),
      ).resolves.toBeTypeOf("string");
    });

    it("accepts a genuine leap day", async () => {
      mocks.xeroGet.mockResolvedValue({ Reports: [{ ReportName: "P&L" }] });
      await expect(
        dispatchToolCall(makeEnv(), "get_balance_sheet", { date: "2024-02-29" }),
      ).resolves.toBeTypeOf("string");
    });

    // Regression: the bare YYYY-MM-DD regex accepted these and Xero rejected them
    // with an opaque upstream error.
    it.each(["9999-99-99", "2026-02-30", "2026-13-01", "2025-02-29", "2026-00-10"])(
      "rejects the impossible date %s",
      async (date) => {
        const msg = await rejectionMessage(
          dispatchToolCall(makeEnv(), "get_balance_sheet", { date }),
        );
        expect(msg).toMatch(/calendar date|YYYY-MM-DD/i);
        expect(mocks.xeroGet).not.toHaveBeenCalled();
      },
    );
  });
});

// ── Where-clause sanitisation ──────────────────────────────────────────────────

describe("list_contacts name filter", () => {
  async function whereFor(name: string): Promise<string> {
    mocks.xeroGet.mockResolvedValue({ Contacts: [{ ContactID: CONTACT_ID }] });
    await dispatchToolCall(makeEnv(), "list_contacts", { name });
    const params = mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string> | undefined;
    return params?.["where"] ?? "";
  }

  it("strips quotes and DSL operators", async () => {
    const where = await whereFor('Acme") || Name.Contains("');
    expect(where).toBe('Name.Contains("Acme  Name.Contains")');
    expect(where).not.toContain("||");
  });

  // Regression: an unescaped trailing backslash left the string unterminated.
  it("strips backslashes", async () => {
    const where = await whereFor("Acme\\");
    expect(where).toBe('Name.Contains("Acme")');
    expect(where).not.toContain("\\");
  });

  it("caps the filter at 100 chars (schema allows up to 200)", async () => {
    const where = await whereFor("a".repeat(200));
    expect(where).toBe(`Name.Contains("${"a".repeat(100)}")`);
  });

  it("rejects a name longer than the schema maximum before it reaches the filter", async () => {
    await expect(
      dispatchToolCall(makeEnv(), "list_contacts", { name: "a".repeat(201) }),
    ).rejects.toThrow();
  });

  it("omits the where clause entirely when no name is given", async () => {
    mocks.xeroGet.mockResolvedValue({ Contacts: [] });
    await dispatchToolCall(makeEnv(), "list_contacts", {});
    const params = mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string> | undefined;
    expect(params?.["where"]).toBeUndefined();
  });
});

// ── create_contact ─────────────────────────────────────────────────────────────

describe("create_contact", () => {
  async function payloadFor(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    mocks.xeroPost.mockResolvedValue({ Contacts: [{ ContactID: CONTACT_ID, Name: "Acme" }] });
    await dispatchToolCall(makeEnv(), "create_contact", args);
    const body = mocks.xeroPost.mock.calls[0]?.[2] as { Contacts?: Array<Record<string, unknown>> };
    return body.Contacts?.[0] ?? {};
  }

  // Xero derives IsCustomer/IsSupplier from invoice history; both are read-only on
  // the Contacts endpoint. Sending them made the tool look like it had a classification
  // knob, so a false read-back looked like a failed write instead of expected behaviour.
  it("does not send the read-only IsCustomer/IsSupplier flags", async () => {
    const payload = await payloadFor({ name: "Acme" });
    expect(payload).not.toHaveProperty("IsCustomer");
    expect(payload).not.toHaveProperty("IsSupplier");
  });

  it("rejects is_customer/is_supplier rather than silently ignoring them", async () => {
    await expect(
      dispatchToolCall(makeEnv(), "create_contact", { name: "Acme", is_customer: true }),
    ).rejects.toThrow();
  });

  it("tells the caller how the customer classification is actually derived", () => {
    const def = toolDefinitions.find((d) => d.name === "create_contact");
    expect(def?.description).toMatch(/invoice/i);
  });

  it("sends TaxNumber, FirstName and LastName when supplied", async () => {
    const payload = await payloadFor({
      name: "Jane Doe",
      tax_number: "123-456-789",
      first_name: "Jane",
      last_name: "Doe",
    });
    expect(payload["TaxNumber"]).toBe("123-456-789");
    expect(payload["FirstName"]).toBe("Jane");
    expect(payload["LastName"]).toBe("Doe");
  });

  // create previously had no address support at all, so "add this customer with their
  // billing address" needed a create followed by an update.
  it("sets both address types in one call", async () => {
    const payload = await payloadFor({
      name: "Acme",
      street_address: { line1: "1 Queen St", city: "Auckland" },
      billing_address: { line1: "PO Box 9", city: "Auckland" },
    });
    expect(payload["Addresses"]).toEqual([
      { AddressType: "STREET", AddressLine1: "1 Queen St", City: "Auckland" },
      { AddressType: "POBOX", AddressLine1: "PO Box 9", City: "Auckland" },
    ]);
  });

  it("omits Addresses entirely when no address is supplied", async () => {
    const payload = await payloadFor({ name: "Acme" });
    expect(payload).not.toHaveProperty("Addresses");
  });

  it("rejects unknown keys inside an address", async () => {
    await expect(
      dispatchToolCall(makeEnv(), "create_contact", {
        name: "Acme",
        street_address: { line1: "1 Queen St", suburb: "Ponsonby" },
      }),
    ).rejects.toThrow();
  });

  it("still sends the fields Xero does accept", async () => {
    const payload = await payloadFor({ name: "Acme", email: "a@b.com", phone: "555" });
    expect(payload["Name"]).toBe("Acme");
    expect(payload["EmailAddress"]).toBe("a@b.com");
    expect(payload["Phones"]).toEqual([{ PhoneType: "DEFAULT", PhoneNumber: "555" }]);
  });
});

// ── Line amount types ──────────────────────────────────────────────────────────

describe("line_amount_types normalisation", () => {
  async function invoicePayload(lineAmountTypes?: string): Promise<Record<string, unknown>> {
    mocks.xeroPost.mockResolvedValue({ Invoices: [{ InvoiceID: INVOICE_ID }] });
    await dispatchToolCall(makeEnv(), "create_invoice", {
      contact_id: CONTACT_ID,
      line_items: [{ description: "Photography", unit_amount: 500 }],
      ...(lineAmountTypes !== undefined ? { line_amount_types: lineAmountTypes } : {}),
    });
    const body = mocks.xeroPost.mock.calls[0]?.[2] as { Invoices: Array<Record<string, unknown>> };
    return body.Invoices[0] ?? {};
  }

  it("defaults invoices to Exclusive", async () => {
    expect((await invoicePayload()).LineAmountTypes).toBe("Exclusive");
  });

  it("accepts any casing", async () => {
    expect((await invoicePayload("inclusive")).LineAmountTypes).toBe("Inclusive");
    mocks.xeroPost.mockReset();
    expect((await invoicePayload("  NOTAX  ".toLowerCase().trim())).LineAmountTypes).toBe("NoTax");
  });

  it("rejects an unknown value with a message naming the valid ones", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_invoice", {
        contact_id: CONTACT_ID,
        line_items: [{ description: "x", unit_amount: 1 }],
        line_amount_types: "GstFree",
      }),
    );
    expect(msg).toMatch(/Exclusive, Inclusive, NoTax/);
  });

  it("defaults bank transactions to Inclusive, matching a NZ bank statement", async () => {
    mocks.xeroPut.mockResolvedValue({ BankTransactions: [{ BankTransactionID: "bt1" }] });
    await dispatchToolCall(makeEnv(), "create_bank_transaction", {
      type: "SPEND",
      contact_name: "Z Energy",
      bank_account_code: "090",
      line_items: [{ description: "Fuel", unit_amount: 120, account_code: "429" }],
    });
    const body = mocks.xeroPut.mock.calls[0]?.[2] as {
      BankTransactions: Array<Record<string, unknown>>;
    };
    expect(body.BankTransactions[0]?.LineAmountTypes).toBe("Inclusive");
  });
});

// ── Reference helpers ──────────────────────────────────────────────────────────

describe("contact and account references", () => {
  it("requires either contact_id or contact_name", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_bank_transaction", {
        type: "SPEND",
        bank_account_code: "090",
        line_items: [{ description: "x", unit_amount: 1, account_code: "429" }],
      }),
    );
    expect(msg).toMatch(/contact_id or contact_name/);
  });

  it("names the bank_account field in its error, not the generic 'account'", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_bank_transaction", {
        type: "SPEND",
        contact_name: "Z Energy",
        line_items: [{ description: "x", unit_amount: 1, account_code: "429" }],
      }),
    );
    expect(msg).toMatch(/bank_account_id or bank_account_code/);
  });

  it("prefers the id over the code when both are supplied", async () => {
    mocks.xeroPut.mockResolvedValue({ BankTransactions: [{}] });
    await dispatchToolCall(makeEnv(), "create_bank_transaction", {
      type: "RECEIVE",
      contact_id: CONTACT_ID,
      bank_account_id: INVOICE_ID,
      bank_account_code: "090",
      line_items: [{ description: "x", unit_amount: 1, account_code: "200" }],
    });
    const body = mocks.xeroPut.mock.calls[0]?.[2] as {
      BankTransactions: Array<{ BankAccount: Record<string, string> }>;
    };
    expect(body.BankTransactions[0]?.BankAccount).toEqual({ AccountID: INVOICE_ID });
  });

  it("requires an account_code on every bank transaction line item", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_bank_transaction", {
        type: "SPEND",
        contact_name: "Z Energy",
        bank_account_code: "090",
        line_items: [
          { description: "ok", unit_amount: 1, account_code: "429" },
          { description: "missing code", unit_amount: 2 },
        ],
      }),
    );
    expect(msg).toMatch(/account_code/);
    expect(mocks.xeroPut).not.toHaveBeenCalled();
  });
});

// ── update_invoice guards ──────────────────────────────────────────────────────

describe("update_invoice", () => {
  it("refuses an update with no fields", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "update_invoice", { invoice_id: INVOICE_ID }),
    );
    expect(msg).toMatch(/No fields provided/i);
  });

  it("refuses line_amount_types without line_items", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "update_invoice", {
        invoice_id: INVOICE_ID,
        line_amount_types: "Inclusive",
      }),
    );
    expect(msg).toMatch(/only be set when line_items/i);
  });

  it("sends only the fields supplied", async () => {
    mocks.xeroPost.mockResolvedValue({ Invoices: [{ InvoiceID: INVOICE_ID }] });
    await dispatchToolCall(makeEnv(), "update_invoice", {
      invoice_id: INVOICE_ID,
      status: "AUTHORISED",
    });
    const body = mocks.xeroPost.mock.calls[0]?.[2] as {
      Invoices: Array<Record<string, unknown>>;
    };
    expect(Object.keys(body.Invoices[0] ?? {})).toEqual(["Status"]);
  });
});

// ── Write budget ───────────────────────────────────────────────────────────────

describe("write budget", () => {
  // Guards against a future create_/update_/email_ tool silently bypassing the budget.
  it("covers every mutating tool in the published surface", () => {
    const looksMutating = toolDefinitions
      .map((d) => d.name)
      .filter((n) => /^(create|update|email|delete|void|send)_/.test(n));
    expect([...looksMutating].sort()).toEqual([...MUTATING_TOOLS].sort());
  });

  it("lists no read-only tool as mutating", () => {
    for (const name of MUTATING_TOOLS) {
      expect(name).not.toMatch(/^(get|list)_/);
    }
  });

  it("blocks a mutating tool when the budget is exhausted, without calling Xero", async () => {
    const env = makeEnv({ RATE_LIMIT_WRITE: stubLimiter(false) });
    const msg = await rejectionMessage(
      dispatchToolCall(env, "email_invoice", { invoice_id: INVOICE_ID }),
    );
    expect(msg).toMatch(/was NOT performed/);
    expect(mocks.xeroPost).not.toHaveBeenCalled();
  });

  it("still allows read tools when the write budget is exhausted", async () => {
    const env = makeEnv({ RATE_LIMIT_WRITE: stubLimiter(false) });
    mocks.xeroGet.mockResolvedValue({ Contacts: [{ ContactID: CONTACT_ID }] });
    await expect(dispatchToolCall(env, "list_contacts", {})).resolves.toBeTypeOf("string");
  });

  it("fails open when the limiter itself throws", async () => {
    const env = makeEnv({ RATE_LIMIT_WRITE: throwingLimiter() });
    mocks.xeroPost.mockResolvedValue({});
    await expect(
      dispatchToolCall(env, "email_invoice", { invoice_id: INVOICE_ID }),
    ).resolves.toBeTypeOf("string");
  });
});
