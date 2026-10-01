import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv, xeroDate } from "./helpers.js";

const mocks = vi.hoisted(() => ({
  xeroGet: vi.fn(),
  xeroPost: vi.fn(),
  xeroPut: vi.fn(),
  xeroPutBinary: vi.fn(),
}));

vi.mock("../src/xero.js", () => mocks);

const { dispatchToolCall, toolDefinitions, MUTATING_TOOLS, TOOL_ANNOTATIONS } = await import(
  "../src/tools.js"
);
const { summariseAgedBalances } = await import("../src/sanitize.js");

const ACCOUNT_ID = "11111111-2222-3333-4444-555555555555";
const INVOICE_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TXN_ID = "99999999-8888-7777-6666-555555555555";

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
  for (const m of Object.values(mocks)) {
    m.mockReset();
    m.mockResolvedValue({});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ── Annotations ────────────────────────────────────────────────────────────────

describe("tool annotations", () => {
  it("publishes annotations on every tool", () => {
    for (const def of toolDefinitions) {
      expect((def as { annotations?: unknown }).annotations, def.name).toBeDefined();
    }
    expect(Object.keys(TOOL_ANNOTATIONS).sort()).toEqual(toolDefinitions.map((d) => d.name).sort());
  });

  it("marks exactly the write-budgeted tools as not read-only", () => {
    const writes = Object.entries(TOOL_ANNOTATIONS)
      .filter(([, a]) => !a.readOnlyHint)
      .map(([n]) => n)
      .sort();
    expect(writes).toEqual([...MUTATING_TOOLS].sort());
  });

  it("flags email_invoice as reaching outside Xero", () => {
    expect(TOOL_ANNOTATIONS.email_invoice?.openWorldHint).toBe(true);
  });
});

// ── Idempotency ────────────────────────────────────────────────────────────────

describe("idempotency keys", () => {
  const payment = { invoice_id: INVOICE_ID, amount: 115, account_code: "090", date: "2026-09-30" };

  const keyOf = (call: unknown[] | undefined): string | undefined =>
    (call?.[3] as { idempotencyKey?: string } | undefined)?.idempotencyKey;

  it("sends the same key for the same payment regardless of argument order", async () => {
    await dispatchToolCall(makeEnv(), "create_payment", payment);
    await dispatchToolCall(makeEnv(), "create_payment", {
      date: "2026-09-30",
      account_code: "090",
      amount: 115,
      invoice_id: INVOICE_ID,
    });
    const [a, b] = mocks.xeroPut.mock.calls.map(keyOf);
    expect(a).toMatch(/^xero-mcp-[0-9a-f]{64}$/);
    expect(a).toBe(b);
  });

  it("sends a different key when the amount differs", async () => {
    await dispatchToolCall(makeEnv(), "create_payment", payment);
    await dispatchToolCall(makeEnv(), "create_payment", { ...payment, amount: 116 });
    const [a, b] = mocks.xeroPut.mock.calls.map(keyOf);
    expect(a).not.toBe(b);
  });

  it("rolls the key over at the next UTC day", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T10:00:00Z"));
    await dispatchToolCall(makeEnv(), "create_payment", payment);
    vi.setSystemTime(new Date("2026-10-02T10:00:00Z"));
    await dispatchToolCall(makeEnv(), "create_payment", payment);
    const [a, b] = mocks.xeroPut.mock.calls.map(keyOf);
    expect(a).not.toBe(b);
  });

  it("keys every create tool", async () => {
    await dispatchToolCall(makeEnv(), "create_contact", { name: "Acme" });
    await dispatchToolCall(makeEnv(), "create_invoice", {
      contact_id: ACCOUNT_ID,
      line_items: [{ description: "Work", unit_amount: 100 }],
    });
    await dispatchToolCall(makeEnv(), "create_bank_transaction", {
      type: "SPEND",
      contact_name: "Z Energy",
      bank_account_code: "090",
      line_items: [{ description: "Fuel", unit_amount: 80, account_code: "449" }],
    });
    for (const call of [...mocks.xeroPost.mock.calls, ...mocks.xeroPut.mock.calls]) {
      expect(keyOf(call)).toMatch(/^xero-mcp-/);
    }
  });

  it("does not key updates, so repeating an earlier value still applies", async () => {
    await dispatchToolCall(makeEnv(), "update_invoice", { invoice_id: INVOICE_ID, due_date: "2026-10-20" });
    expect(keyOf(mocks.xeroPost.mock.calls[0])).toBeUndefined();
  });
});

// ── Bank transactions ──────────────────────────────────────────────────────────

describe("create_bank_transaction", () => {
  const base = {
    type: "SPEND",
    contact_name: "Z Energy",
    bank_account_code: "090",
    line_items: [{ description: "Fuel", unit_amount: 80, account_code: "449" }],
  };

  it("rejects is_reconciled rather than silently dropping it", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_bank_transaction", { ...base, is_reconciled: true }),
    );
    expect(msg).toMatch(/is_reconciled|unrecognized/i);
    expect(mocks.xeroPut).not.toHaveBeenCalled();
  });

  it("never sends IsReconciled", async () => {
    await dispatchToolCall(makeEnv(), "create_bank_transaction", base);
    const body = mocks.xeroPut.mock.calls[0]?.[2] as { BankTransactions: Array<Record<string, unknown>> };
    expect(body.BankTransactions[0]).not.toHaveProperty("IsReconciled");
  });
});

describe("list_bank_transactions filters", () => {
  it("builds one where clause from every filter", async () => {
    await dispatchToolCall(makeEnv(), "list_bank_transactions", {
      bank_account_id: ACCOUNT_ID,
      from_date: "2026-09-01",
      to_date: "2026-09-30",
      is_reconciled: false,
      type: "SPEND",
    });
    const params = mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string>;
    expect(params.where).toBe(
      `BankAccount.AccountID=Guid("${ACCOUNT_ID}")&&Date>=DateTime(2026,09,01)&&Date<=DateTime(2026,09,30)&&IsReconciled==false&&Type=="SPEND"`,
    );
    expect(params.order).toBe("Date DESC");
  });

  it("sends no where clause when unfiltered", async () => {
    await dispatchToolCall(makeEnv(), "list_bank_transactions", {});
    const params = mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string>;
    expect(params.where).toBeUndefined();
    expect(mocks.xeroGet.mock.calls[0]?.[3]).toBeUndefined();
  });

  it("passes modified_since as If-Modified-Since", async () => {
    await dispatchToolCall(makeEnv(), "list_bank_transactions", { modified_since: "2026-09-15" });
    expect(mocks.xeroGet.mock.calls[0]?.[3]).toEqual({ "If-Modified-Since": "2026-09-15T00:00:00" });
  });

  it("rejects a reversed date range before calling Xero", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "list_bank_transactions", {
        from_date: "2026-09-30",
        to_date: "2026-09-01",
      }),
    );
    expect(msg).toMatch(/after/);
    expect(mocks.xeroGet).not.toHaveBeenCalled();
  });

  it("returns compact JSON", async () => {
    mocks.xeroGet.mockResolvedValue({
      BankTransactions: [{ BankTransactionID: TXN_ID, Type: "SPEND", Total: 80 }],
    });
    const out = await dispatchToolCall(makeEnv(), "list_bank_transactions", {});
    expect(out).not.toContain("\n");
    expect(JSON.parse(out)).toHaveLength(1);
  });
});

// ── Other new reads ────────────────────────────────────────────────────────────

describe("list_payments", () => {
  it("filters by invoice and reconciled state", async () => {
    await dispatchToolCall(makeEnv(), "list_payments", { invoice_id: INVOICE_ID, is_reconciled: true });
    const params = mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string>;
    expect(mocks.xeroGet.mock.calls[0]?.[0]).toBe("/Payments");
    expect(params.where).toBe(`IsReconciled==true&&Invoice.InvoiceID=Guid("${INVOICE_ID}")`);
  });
});

describe("list_tax_rates", () => {
  it("defaults to active rates only", async () => {
    await dispatchToolCall(makeEnv(), "list_tax_rates", {});
    expect((mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string>).where).toBe('Status=="ACTIVE"');
  });
});

describe("get_bank_summary", () => {
  it("calls the BankSummary report with the date range", async () => {
    await dispatchToolCall(makeEnv(), "get_bank_summary", { from_date: "2026-09-01", to_date: "2026-09-30" });
    expect(mocks.xeroGet.mock.calls[0]?.[0]).toBe("/Reports/BankSummary");
    expect(mocks.xeroGet.mock.calls[0]?.[2]).toEqual({ fromDate: "2026-09-01", toDate: "2026-09-30" });
  });
});

// ── Aged balances ──────────────────────────────────────────────────────────────

describe("summariseAgedBalances", () => {
  const inv = (id: string, contact: string, due: string, amountDue: number) => ({
    InvoiceID: id,
    InvoiceNumber: `INV-${id}`,
    Contact: { ContactID: contact, Name: contact },
    DueDate: xeroDate(due),
    AmountDue: amountDue,
    CurrencyCode: "NZD",
  });

  it("puts each boundary day in the right bucket", () => {
    const { totalsByCurrency } = summariseAgedBalances(
      [
        inv("1", "A", "2026-10-01", 1), // due today → current
        inv("2", "A", "2026-08-31", 10), // 31 days → 31-60
        inv("3", "A", "2026-09-01", 100), // 30 days → 1-30
        inv("4", "A", "2026-07-03", 1000), // 90 days → 61-90
        inv("5", "A", "2026-07-02", 10000), // 91 days → 90+
      ],
      "2026-10-01",
    );
    expect(totalsByCurrency.NZD).toEqual({
      current: 1,
      days1to30: 100,
      days31to60: 10,
      days61to90: 1000,
      over90: 10000,
      total: 11111,
    });
  });

  it("skips fully paid invoices and sorts contacts by amount owed", () => {
    const { contacts, overdueInvoices } = summariseAgedBalances(
      [inv("1", "Small", "2026-09-01", 50), inv("2", "Big", "2026-09-20", 500), inv("3", "Paid", "2026-01-01", 0)],
      "2026-10-01",
    );
    expect((contacts as Array<{ contact: string }>).map((c) => c.contact)).toEqual(["Big", "Small"]);
    expect((overdueInvoices as Array<{ number: string }>)[0]?.number).toBe("INV-1");
  });

  it("rounds to cents", () => {
    const { totalsByCurrency } = summariseAgedBalances(
      [inv("1", "A", "2026-09-30", 0.1), inv("2", "A", "2026-09-30", 0.2)],
      "2026-10-01",
    );
    expect(totalsByCurrency.NZD?.total).toBe(0.3);
  });
});

describe("get_aged_balances", () => {
  it("pages until a short page and asks for summary-only invoices", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T10:00:00Z"));
    const full = Array.from({ length: 100 }, (_, i) => ({
      InvoiceID: `id-${i}`,
      Contact: { ContactID: "c1", Name: "Acme" },
      DueDate: xeroDate("2026-09-01"),
      AmountDue: 1,
    }));
    mocks.xeroGet.mockResolvedValueOnce({ Invoices: full }).mockResolvedValueOnce({ Invoices: full.slice(0, 5) });
    const out = JSON.parse(await dispatchToolCall(makeEnv(), "get_aged_balances", {}));
    expect(mocks.xeroGet).toHaveBeenCalledTimes(2);
    expect((mocks.xeroGet.mock.calls[0]?.[2] as Record<string, string>).summaryOnly).toBe("true");
    expect(out.totalsByCurrency.NZD.days1to30).toBe(105);
    expect(out.warning).toBeUndefined();
  });

  it("warns when it stops at the page cap", async () => {
    const full = Array.from({ length: 100 }, () => ({ AmountDue: 1, DueDate: xeroDate("2026-09-01") }));
    mocks.xeroGet.mockResolvedValue({ Invoices: full });
    const out = JSON.parse(await dispatchToolCall(makeEnv(), "get_aged_balances", { type: "ACCPAY" }));
    expect(mocks.xeroGet).toHaveBeenCalledTimes(10);
    expect(out.warning).toMatch(/incomplete/);
  });
});

// ── Attachments ────────────────────────────────────────────────────────────────

describe("create_attachment", () => {
  const base = { entity_type: "bank_transaction", entity_id: TXN_ID, file_name: "receipt.pdf" };

  it("uploads base64 content to the right endpoint with the right type", async () => {
    mocks.xeroPutBinary.mockResolvedValue({
      Attachments: [{ AttachmentID: "x", FileName: "receipt.pdf", MimeType: "application/pdf", ContentLength: 5 }],
    });
    const out = await dispatchToolCall(makeEnv(), "create_attachment", {
      ...base,
      content_base64: btoa("hello"),
    });
    const [path, , bytes, type] = mocks.xeroPutBinary.mock.calls[0]!;
    expect(path).toBe(`/BankTransactions/${TXN_ID}/Attachments/receipt.pdf`);
    expect(type).toBe("application/pdf");
    expect(new TextDecoder().decode(bytes as ArrayBuffer)).toBe("hello");
    expect(out).toContain("Attachment added");
  });

  it("requires exactly one source", async () => {
    expect(await rejectionMessage(dispatchToolCall(makeEnv(), "create_attachment", base))).toMatch(/exactly one/);
    expect(
      await rejectionMessage(
        dispatchToolCall(makeEnv(), "create_attachment", {
          ...base,
          content_base64: btoa("x"),
          file_url: "https://example.com/r.pdf",
        }),
      ),
    ).toMatch(/exactly one/);
  });

  it("rejects non-https links", async () => {
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_attachment", { ...base, file_url: "http://example.com/r.pdf" }),
    );
    expect(msg).toMatch(/https/);
  });

  it("refuses a share link that returns a web page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } })),
    );
    const msg = await rejectionMessage(
      dispatchToolCall(makeEnv(), "create_attachment", { ...base, file_url: "https://1drv.ms/abc" }),
    );
    expect(msg).toMatch(/web page/);
    expect(mocks.xeroPutBinary).not.toHaveBeenCalled();
  });

  it("downloads a direct link and uploads its bytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("PDFDATA", { headers: { "Content-Type": "application/pdf" } })),
    );
    await dispatchToolCall(makeEnv(), "create_attachment", { ...base, file_url: "https://example.com/r.pdf" });
    expect(new TextDecoder().decode(mocks.xeroPutBinary.mock.calls[0]?.[2] as ArrayBuffer)).toBe("PDFDATA");
  });

  it("rejects file names with path characters or unsupported types", async () => {
    for (const file_name of ["../x.pdf", "a/b.pdf", "virus.exe", "noext"]) {
      const msg = await rejectionMessage(
        dispatchToolCall(makeEnv(), "create_attachment", { ...base, file_name, content_base64: btoa("x") }),
      );
      expect(msg, file_name).toMatch(/file_name/);
    }
  });

  it("is subject to the write budget", () => {
    expect(MUTATING_TOOLS.has("create_attachment")).toBe(true);
  });
});

// ── Connection diagnostics ─────────────────────────────────────────────────────

const { decodeAccessTokenClaims } = await import("../src/auth.js");

describe("decodeAccessTokenClaims", () => {
  const jwt = (claims: object) =>
    `h.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.s`;

  it("reads an array scope claim and the expiry", () => {
    expect(decodeAccessTokenClaims(jwt({ scope: ["a", "b"], exp: 1_790_000_000 }))).toEqual({
      scopes: ["a", "b"],
      expiresAt: new Date(1_790_000_000_000).toISOString(),
    });
  });

  it("reads a space-separated scope claim", () => {
    expect(decodeAccessTokenClaims(jwt({ scope: "a b" }))?.scopes).toEqual(["a", "b"]);
  });

  it("returns null for something that isn't a JWT", () => {
    expect(decodeAccessTokenClaims("opaque-token")).toBeNull();
    expect(decodeAccessTokenClaims("a.!!!.c")).toBeNull();
  });
});

describe("sanitizePaymentList", () => {
  it("falls back to the account code when Xero omits the name", async () => {
    const { sanitizePaymentList } = await import("../src/sanitize.js");
    const [row] = sanitizePaymentList([{ PaymentID: "p", Amount: 1, Account: { AccountID: "x", Code: "600" } }]) as Array<{ bankAccount: string }>;
    expect(row?.bankAccount).toBe("600");
  });
});
