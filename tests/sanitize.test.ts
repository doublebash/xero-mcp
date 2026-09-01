import { describe, expect, it } from "vitest";
import {
  parseXeroDate,
  sanitizeAccountList,
  sanitizeBankTransaction,
  sanitizeBankTransactionList,
  sanitizeContact,
  sanitizeContactList,
  sanitizeInvoice,
  sanitizeInvoiceList,
  sanitizeOrganisation,
  sanitizePayment,
  sanitizeReport,
} from "../src/sanitize.js";
import { xeroDate } from "./helpers.js";

describe("parseXeroDate", () => {
  it("converts a Xero date to an ISO day", () => {
    expect(parseXeroDate(xeroDate("2026-03-15"))).toBe("2026-03-15");
  });

  it("handles negative (pre-epoch) timestamps", () => {
    expect(parseXeroDate("/Date(-86400000+0000)/")).toBe("1969-12-31");
  });

  it("returns the raw value for an unrecognised format", () => {
    expect(parseXeroDate("2026-03-15")).toBe("2026-03-15");
    expect(parseXeroDate("not a date")).toBe("not a date");
  });

  // Regression: parseInt("9999999999999999999") is finite but outside Date's range,
  // so new Date(ms).toISOString() threw RangeError and took the whole tool call down.
  it("degrades instead of throwing on an out-of-range timestamp", () => {
    const raw = "/Date(99999999999999999999+0000)/";
    expect(() => parseXeroDate(raw)).not.toThrow();
    expect(parseXeroDate(raw)).toBe(raw);
  });

  it("degrades instead of throwing on a hugely negative timestamp", () => {
    const raw = "/Date(-99999999999999999999+0000)/";
    expect(() => parseXeroDate(raw)).not.toThrow();
    expect(parseXeroDate(raw)).toBe(raw);
  });

  it("accepts a timestamp exactly at the Date boundary", () => {
    expect(() => parseXeroDate("/Date(8640000000000000+0000)/")).not.toThrow();
  });
});

/**
 * ToolError sets Error.message to the INTERNAL message, so a bare `toThrow(/…/)` only
 * ever checks the internal text. Operators see `userMessage`, so assert against that.
 */
function expectToolError(fn: () => unknown, userMessagePattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  if (thrown === undefined) throw new Error("expected the call to throw, but it returned");
  const err = thrown as { userMessage?: string; message?: string };
  expect(err.userMessage ?? err.message ?? "").toMatch(userMessagePattern);
}

describe("money-field handling", () => {
  it("passes through real numbers, including zero and negatives", () => {
    const [out] = sanitizeInvoiceList([{ Total: 0, AmountDue: -12.5 }]) as Array<{
      total: number | null;
      amountDue: number | null;
    }>;
    expect(out?.total).toBe(0);
    expect(out?.amountDue).toBe(-12.5);
  });

  it("reports a genuinely absent amount as null", () => {
    const [out] = sanitizeInvoiceList([{ Total: 100 }]) as Array<{ amountDue: number | null }>;
    expect(out?.amountDue).toBeNull();
  });

  it("normalises a numeric string rather than dropping it", () => {
    const [out] = sanitizeInvoiceList([{ Total: "1234.56" }]) as Array<{ total: number | null }>;
    expect(out?.total).toBe(1234.56);
  });

  // The point of the money() guard: schema drift must surface as an error, never as a
  // confidently-reported wrong figure.
  it("throws rather than reporting null when Xero returns a non-numeric total", () => {
    expectToolError(() => sanitizeInvoiceList([{ Total: { amount: 100 } }]), /unexpected value/i);
  });

  it("throws on a non-numeric string total", () => {
    expectToolError(() => sanitizeInvoiceList([{ Total: "not a number" }]), /unexpected value/i);
  });

  it("surfaces a user-facing message that refuses to report a possibly-wrong figure", () => {
    expectToolError(() => sanitizeInvoiceList([{ Total: {} }]), /may be wrong/i);
  });

  it("throws on a non-finite total", () => {
    expect(() => sanitizeInvoiceList([{ Total: Number.POSITIVE_INFINITY }])).toThrow(
      /non-finite/i,
    );
  });

  it("names the offending field in the error", () => {
    expect(() => sanitizePayment({ Amount: true })).toThrow(/Payment\.Amount/);
  });

  it("guards line item amounts too", () => {
    expect(() =>
      sanitizeInvoice({ LineItems: [{ Description: "x", UnitAmount: "abc" }] }),
    ).toThrow(/LineItem\.UnitAmount/);
  });

  it("guards bank transaction totals", () => {
    expect(() => sanitizeBankTransactionList([{ Total: [] }])).toThrow(
      /BankTransaction\.Total/,
    );
  });
});

describe("sanitizeContactList", () => {
  it("prefers the DEFAULT phone, falling back to the first", () => {
    const [out] = sanitizeContactList([
      {
        ContactID: "c1",
        Name: "Acme",
        Phones: [
          { PhoneType: "MOBILE", PhoneNumber: "111" },
          { PhoneType: "DEFAULT", PhoneNumber: "222" },
        ],
      },
    ]) as Array<{ phone: string | null }>;
    expect(out?.phone).toBe("222");
  });

  it("falls back to the first phone when no DEFAULT exists", () => {
    const [out] = sanitizeContactList([
      { ContactID: "c1", Phones: [{ PhoneType: "MOBILE", PhoneNumber: "111" }] },
    ]) as Array<{ phone: string | null }>;
    expect(out?.phone).toBe("111");
  });

  it("reports null phone when the contact has none", () => {
    const [out] = sanitizeContactList([{ ContactID: "c1" }]) as Array<{ phone: string | null }>;
    expect(out?.phone).toBeNull();
  });

  it("exposes FirstName/LastName so a person contact can be read back", () => {
    const out = sanitizeContact({
      ContactID: "c1",
      Name: "Jane Doe",
      FirstName: "Jane",
      LastName: "Doe",
    }) as { firstName: string | null; lastName: string | null };
    expect(out.firstName).toBe("Jane");
    expect(out.lastName).toBe("Doe");
  });

  it("nulls FirstName/LastName for an organisation contact that has neither", () => {
    const out = sanitizeContact({ ContactID: "c1", Name: "Acme Ltd" }) as {
      firstName: string | null;
      lastName: string | null;
    };
    expect(out.firstName).toBeNull();
    expect(out.lastName).toBeNull();
  });

  it("defaults isCustomer/isSupplier to false rather than undefined", () => {
    const [out] = sanitizeContactList([{ ContactID: "c1" }]) as Array<{
      isCustomer: boolean;
      isSupplier: boolean;
    }>;
    expect(out?.isCustomer).toBe(false);
    expect(out?.isSupplier).toBe(false);
  });
});

describe("sanitizeContact", () => {
  it("drops phone entries with no number", () => {
    const out = sanitizeContact({
      ContactID: "c1",
      Phones: [
        { PhoneType: "DEFAULT", PhoneNumber: "" },
        { PhoneType: "MOBILE", PhoneNumber: "999" },
      ],
    }) as { phones: Array<{ number?: string }> };
    expect(out.phones).toHaveLength(1);
    expect(out.phones[0]?.number).toBe("999");
  });

  it("returns empty arrays, not undefined, when phones/addresses are absent", () => {
    const out = sanitizeContact({ ContactID: "c1" }) as {
      phones: unknown[];
      addresses: unknown[];
    };
    expect(out.phones).toEqual([]);
    expect(out.addresses).toEqual([]);
  });

  it("maps address fields to the flattened shape", () => {
    const out = sanitizeContact({
      ContactID: "c1",
      Addresses: [{ AddressType: "STREET", AddressLine1: "1 Main St", PostalCode: "1010" }],
    }) as { addresses: Array<{ type?: string; line1?: string | null; postcode?: string | null }> };
    expect(out.addresses[0]).toMatchObject({
      type: "STREET",
      line1: "1 Main St",
      postcode: "1010",
    });
  });
});

describe("sanitizeInvoice", () => {
  it("defaults currency to NZD when Xero omits it", () => {
    const out = sanitizeInvoice({ InvoiceID: "i1" }) as { currency: string };
    expect(out.currency).toBe("NZD");
  });

  it("preserves an explicit non-NZD currency", () => {
    const out = sanitizeInvoice({ InvoiceID: "i1", CurrencyCode: "AUD" }) as { currency: string };
    expect(out.currency).toBe("AUD");
  });

  it("converts both date fields", () => {
    const out = sanitizeInvoice({
      Date: xeroDate("2026-01-02"),
      DueDate: xeroDate("2026-02-02"),
    }) as { date: string | null; dueDate: string | null };
    expect(out.date).toBe("2026-01-02");
    expect(out.dueDate).toBe("2026-02-02");
  });
});

describe("sanitizeAccountList", () => {
  it("coerces SystemAccount to an isSystem boolean", () => {
    const rows = sanitizeAccountList([
      { AccountID: "a1", SystemAccount: "DEBTORS" },
      { AccountID: "a2" },
    ]) as Array<{ isSystem: boolean }>;
    expect(rows[0]?.isSystem).toBe(true);
    expect(rows[1]?.isSystem).toBe(false);
  });
});

describe("sanitizeBankTransaction", () => {
  it("nests bank account fields even when absent", () => {
    const out = sanitizeBankTransaction({ BankTransactionID: "b1" }) as {
      bankAccount: { id: string | null; code: string | null; name: string | null };
    };
    expect(out.bankAccount).toEqual({ id: null, code: null, name: null });
  });
});

describe("sanitizeOrganisation", () => {
  it("formats financial year end only when both parts are present", () => {
    const both = sanitizeOrganisation({
      FinancialYearEndDay: 31,
      FinancialYearEndMonth: 3,
    }) as { financialYearEnd: string | null };
    expect(both.financialYearEnd).toBe("31/3");

    const partial = sanitizeOrganisation({ FinancialYearEndDay: 31 }) as {
      financialYearEnd: string | null;
    };
    expect(partial.financialYearEnd).toBeNull();
  });
});

describe("sanitizeReport", () => {
  it("returns a placeholder when there is no report", () => {
    expect(sanitizeReport({})).toBe("No report data returned.");
    expect(sanitizeReport({ Reports: [] })).toBe("No report data returned.");
  });

  it("renders header, section, row and summary rows", () => {
    const out = sanitizeReport({
      Reports: [
        {
          ReportName: "Profit and Loss",
          ReportDate: "31 March 2026",
          Rows: [
            { RowType: "Header", Cells: [{ Value: "Account" }, { Value: "Total" }] },
            {
              RowType: "Section",
              Title: "Income",
              Rows: [{ RowType: "Row", Cells: [{ Value: "Sales" }, { Value: 1000 }] }],
            },
            { RowType: "SummaryRow", Cells: [{ Value: "Net" }, { Value: 1000 }] },
          ],
        },
      ],
    });
    expect(out).toContain("Profit and Loss");
    expect(out).toContain("31 March 2026");
    expect(out).toContain("Income");
    expect(out).toContain("Sales");
    expect(out).toContain("Net");
  });

  it("tolerates a report with no rows", () => {
    expect(() => sanitizeReport({ Reports: [{ ReportName: "Empty" }] })).not.toThrow();
  });

  // Regression: the recursive call used `lines.push(...formatReportRows(...))`, spreading
  // a STRING, so each character of a section's rows became its own output line. Every
  // P&L and Balance Sheet with sections rendered as a vertical column of characters.
  it("keeps section rows on one line each instead of exploding into characters", () => {
    const out = sanitizeReport({
      Reports: [
        {
          ReportName: "Balance Sheet",
          Rows: [
            {
              RowType: "Section",
              Title: "Assets",
              Rows: [
                { RowType: "Row", Cells: [{ Value: "Bank Account" }, { Value: "5000.00" }] },
                { RowType: "Row", Cells: [{ Value: "Accounts Receivable" }, { Value: "250.00" }] },
              ],
            },
          ],
        },
      ],
    });

    // The give-away symptom was single-character lines.
    const contentLines = out.split("\n").filter((l) => l.trim() !== "");
    const singleCharLines = contentLines.filter((l) => l.trim().length === 1);
    expect(singleCharLines).toEqual([]);

    // Each account and its amount must share one line.
    const bankLine = contentLines.find((l) => l.includes("Bank Account"));
    expect(bankLine).toBeDefined();
    expect(bankLine).toContain("5000.00");

    const arLine = contentLines.find((l) => l.includes("Accounts Receivable"));
    expect(arLine).toBeDefined();
    expect(arLine).toContain("250.00");
  });

  it("indents nested sections", () => {
    const out = sanitizeReport({
      Reports: [
        {
          ReportName: "Nested",
          Rows: [
            {
              RowType: "Section",
              Title: "Outer",
              Rows: [
                {
                  RowType: "Section",
                  Title: "Inner",
                  Rows: [{ RowType: "Row", Cells: [{ Value: "Leaf" }] }],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(out).toContain("Leaf");
    const leafLine = out.split("\n").find((l) => l.includes("Leaf"));
    expect(leafLine?.startsWith(" ")).toBe(true);
  });
});
