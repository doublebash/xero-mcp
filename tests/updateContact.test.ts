import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv } from "./helpers.js";

const mocks = vi.hoisted(() => ({
  xeroGet: vi.fn(),
  xeroPost: vi.fn(),
  xeroPut: vi.fn(),
}));

vi.mock("../src/xero.js", () => mocks);

const { dispatchToolCall } = await import("../src/tools.js");

const CONTACT_ID = "11111111-2222-3333-4444-555555555555";

interface XeroContact {
  ContactID?: string;
  Name?: string;
  FirstName?: string;
  LastName?: string;
  EmailAddress?: string;
  TaxNumber?: string;
  Phones?: Array<Record<string, string>>;
  Addresses?: Array<Record<string, string>>;
}

/**
 * Stateful Xero double: GET returns the current contact, POST applies the payload the
 * way Xero does (only the keys present in the body are replaced) and returns the result.
 *
 * `postDelayMs` is what makes the concurrency tests meaningful, and it has to be on the
 * WRITE, not the read. With the delay on GET, Node drains the first call's entire
 * microtask chain — including its POST — before the second call's timer callback runs,
 * so the mock serialises itself and the race can never appear. Parking each call on a
 * real timer *after* it has read leaves both holding the same baseline, which is exactly
 * the production interleaving. Verified: with the per-contact lock removed, the address
 * test below fails and the street address is silently lost.
 */
function installContactStore(
  initial: XeroContact,
  postDelayMs = 0,
): { current: () => XeroContact } {
  const state: XeroContact = structuredClone(initial);

  mocks.xeroGet.mockImplementation(async () => ({ Contacts: [structuredClone(state)] }));

  mocks.xeroPost.mockImplementation(async (_path: string, _env: unknown, body: unknown) => {
    const incoming = (body as { Contacts: XeroContact[] }).Contacts[0] ?? {};
    if (postDelayMs > 0) await new Promise((r) => setTimeout(r, postDelayMs));
    for (const [key, value] of Object.entries(incoming)) {
      if (key === "ContactID") continue;
      (state as Record<string, unknown>)[key] = structuredClone(value);
    }
    return { Contacts: [structuredClone(state)] };
  });

  return { current: () => structuredClone(state) };
}

function lastPostPayload(): XeroContact {
  const calls = mocks.xeroPost.mock.calls;
  const body = calls[calls.length - 1]?.[2] as { Contacts: XeroContact[] };
  return body.Contacts[0] ?? {};
}

beforeEach(() => {
  mocks.xeroGet.mockReset();
  mocks.xeroPost.mockReset();
  mocks.xeroPut.mockReset();
});

describe("update_contact validation", () => {
  it("refuses an update with no fields, without touching Xero", async () => {
    installContactStore({ ContactID: CONTACT_ID });
    await expect(
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID }),
    ).rejects.toThrow(/No fields provided/i);
    expect(mocks.xeroPost).not.toHaveBeenCalled();
  });

  it("errors when the contact does not exist", async () => {
    mocks.xeroGet.mockResolvedValue({ Contacts: [] });
    await expect(
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "New" }),
    ).rejects.toThrow(/not found/i);
    expect(mocks.xeroPost).not.toHaveBeenCalled();
  });

  it("rejects unknown keys inside an address", async () => {
    installContactStore({ ContactID: CONTACT_ID });
    await expect(
      dispatchToolCall(makeEnv(), "update_contact", {
        contact_id: CONTACT_ID,
        street_address: { line1: "1 Queen St", suburb: "Ponsonby" },
      }),
    ).rejects.toThrow();
  });
});

describe("update_contact scalar merging", () => {
  it("sends only the supplied scalar fields", async () => {
    installContactStore({ ContactID: CONTACT_ID, Name: "Old", EmailAddress: "old@x.co" });
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      email: "new@x.co",
    });
    const payload = lastPostPayload();
    expect(payload.EmailAddress).toBe("new@x.co");
    expect(payload.Name).toBeUndefined();
    expect(payload.Phones).toBeUndefined();
    expect(payload.Addresses).toBeUndefined();
  });

  it("re-fetches after writing so the caller sees the merged result", async () => {
    installContactStore({ ContactID: CONTACT_ID, Name: "Old" });
    const out = await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      name: "Acme Ltd",
    });
    expect(out).toContain("Acme Ltd");
    // One read for the baseline, one read-back after the write.
    expect(mocks.xeroGet).toHaveBeenCalledTimes(2);
  });
});

describe("update_contact new scalar fields", () => {
  it("sends TaxNumber, FirstName and LastName when supplied", async () => {
    installContactStore({ ContactID: CONTACT_ID, Name: "Jane Doe" });
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      tax_number: "123-456-789",
      first_name: "Jane",
      last_name: "Doe",
    });
    const payload = lastPostPayload();
    expect(payload.TaxNumber).toBe("123-456-789");
    expect(payload.FirstName).toBe("Jane");
    expect(payload.LastName).toBe("Doe");
    expect(payload.Name).toBeUndefined();
  });

  // Each new field has to join the hasUpdate check too, or an update that supplies only
  // one of them is rejected as empty before it reaches Xero.
  it.each(["tax_number", "first_name", "last_name"])(
    "treats %s on its own as a real update",
    async (field) => {
      installContactStore({ ContactID: CONTACT_ID, Name: "Jane Doe" });
      await expect(
        dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, [field]: "x" }),
      ).resolves.toContain("Contact updated");
    },
  );

  it("leaves the new fields out of the payload when not supplied", async () => {
    installContactStore({ ContactID: CONTACT_ID, Name: "Jane Doe" });
    await dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "J" });
    const payload = lastPostPayload();
    expect(payload).not.toHaveProperty("TaxNumber");
    expect(payload).not.toHaveProperty("FirstName");
    expect(payload).not.toHaveProperty("LastName");
  });
});

describe("update_contact phone merging", () => {
  it("replaces DEFAULT while preserving other phone types", async () => {
    installContactStore({
      ContactID: CONTACT_ID,
      Phones: [
        { PhoneType: "DEFAULT", PhoneNumber: "111" },
        { PhoneType: "MOBILE", PhoneNumber: "222" },
        { PhoneType: "FAX", PhoneNumber: "333" },
      ],
    });

    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      phone: "999",
    });

    const phones = lastPostPayload().Phones ?? [];
    expect(phones).toContainEqual({ PhoneType: "MOBILE", PhoneNumber: "222" });
    expect(phones).toContainEqual({ PhoneType: "FAX", PhoneNumber: "333" });
    expect(phones).toContainEqual({ PhoneType: "DEFAULT", PhoneNumber: "999" });
    expect(phones.filter((p) => p.PhoneType === "DEFAULT")).toHaveLength(1);
  });

  it("preserves area and country codes on untouched phones", async () => {
    installContactStore({
      ContactID: CONTACT_ID,
      Phones: [
        { PhoneType: "MOBILE", PhoneNumber: "222", PhoneAreaCode: "21", PhoneCountryCode: "64" },
      ],
    });
    await dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, phone: "999" });
    const phones = lastPostPayload().Phones ?? [];
    expect(phones).toContainEqual({
      PhoneType: "MOBILE",
      PhoneNumber: "222",
      PhoneAreaCode: "21",
      PhoneCountryCode: "64",
    });
  });

  it("adds a DEFAULT phone to a contact that had none", async () => {
    installContactStore({ ContactID: CONTACT_ID });
    await dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, phone: "555" });
    expect(lastPostPayload().Phones).toEqual([{ PhoneType: "DEFAULT", PhoneNumber: "555" }]);
  });
});

describe("update_contact address merging", () => {
  const streetAndPobox: XeroContact = {
    ContactID: CONTACT_ID,
    Addresses: [
      { AddressType: "STREET", AddressLine1: "1 Queen St", City: "Auckland", PostalCode: "1010" },
      { AddressType: "POBOX", AddressLine1: "PO Box 1", City: "Auckland" },
    ],
  };

  it("updating the street address preserves the billing address", async () => {
    installContactStore(streetAndPobox);
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      street_address: { line1: "2 King St" },
    });

    const addresses = lastPostPayload().Addresses ?? [];
    const street = addresses.find((a) => a.AddressType === "STREET");
    const pobox = addresses.find((a) => a.AddressType === "POBOX");

    expect(street?.AddressLine1).toBe("2 King St");
    // Fields the caller did not supply survive the merge.
    expect(street?.City).toBe("Auckland");
    expect(street?.PostalCode).toBe("1010");
    expect(pobox?.AddressLine1).toBe("PO Box 1");
  });

  it("maps billing_address to POBOX and leaves STREET alone", async () => {
    installContactStore(streetAndPobox);
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      billing_address: { line1: "PO Box 42", postcode: "1141" },
    });

    const addresses = lastPostPayload().Addresses ?? [];
    expect(addresses.find((a) => a.AddressType === "POBOX")).toMatchObject({
      AddressLine1: "PO Box 42",
      PostalCode: "1141",
    });
    expect(addresses.find((a) => a.AddressType === "STREET")?.AddressLine1).toBe("1 Queen St");
  });

  it("preserves address types it does not manage, such as DELIVERY", async () => {
    installContactStore({
      ContactID: CONTACT_ID,
      Addresses: [
        { AddressType: "STREET", AddressLine1: "1 Queen St" },
        { AddressType: "DELIVERY", AddressLine1: "Loading dock" },
      ],
    });

    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      street_address: { line1: "2 King St" },
    });

    const addresses = lastPostPayload().Addresses ?? [];
    expect(addresses.find((a) => a.AddressType === "DELIVERY")?.AddressLine1).toBe("Loading dock");
  });

  it("creates a STREET address on a contact that had none", async () => {
    installContactStore({ ContactID: CONTACT_ID });
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      street_address: { line1: "1 New Rd", city: "Wellington" },
    });
    expect(lastPostPayload().Addresses).toEqual([
      { AddressType: "STREET", AddressLine1: "1 New Rd", City: "Wellington" },
    ]);
  });

  it("does not send Addresses at all when no address field is supplied", async () => {
    installContactStore(streetAndPobox);
    await dispatchToolCall(makeEnv(), "update_contact", {
      contact_id: CONTACT_ID,
      name: "Renamed",
    });
    expect(lastPostPayload().Addresses).toBeUndefined();
  });
});

describe("update_contact concurrency", () => {
  // Regression for the read-modify-write race. Both calls rewrite the whole Addresses
  // array, so before serialisation the second merged against a stale baseline and
  // silently dropped the first one's change — while still reporting success.
  it("does not lose an address when two updates run concurrently", async () => {
    const store = installContactStore({ ContactID: CONTACT_ID, Addresses: [] }, 10);

    await Promise.all([
      dispatchToolCall(makeEnv(), "update_contact", {
        contact_id: CONTACT_ID,
        street_address: { line1: "1 Queen St" },
      }),
      dispatchToolCall(makeEnv(), "update_contact", {
        contact_id: CONTACT_ID,
        billing_address: { line1: "PO Box 99" },
      }),
    ]);

    const addresses = store.current().Addresses ?? [];
    expect(addresses.find((a) => a.AddressType === "STREET")?.AddressLine1).toBe("1 Queen St");
    expect(addresses.find((a) => a.AddressType === "POBOX")?.AddressLine1).toBe("PO Box 99");
  });

  // Not a race regression: phone and name land in different payload keys, so these never
  // collided even before the lock. Pinned so a future refactor that starts sending the
  // whole contact on every update turns this into a real failure instead of silent loss.
  it("keeps concurrent updates to independent fields", async () => {
    const store = installContactStore(
      {
        ContactID: CONTACT_ID,
        Phones: [
          { PhoneType: "DEFAULT", PhoneNumber: "000" },
          { PhoneType: "MOBILE", PhoneNumber: "222" },
        ],
      },
      10,
    );

    await Promise.all([
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, phone: "111" }),
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "Acme" }),
    ]);

    const after = store.current();
    // The name write must not be clobbered by the phone write's whole-array replace.
    expect(after.Name).toBe("Acme");
    expect(after.Phones).toContainEqual({ PhoneType: "MOBILE", PhoneNumber: "222" });
    expect(after.Phones).toContainEqual({ PhoneType: "DEFAULT", PhoneNumber: "111" });
  });

  it("lets updates to different contacts proceed without serialising against each other", async () => {
    const other = "99999999-8888-7777-6666-555555555555";
    let state: Record<string, XeroContact> = {
      [CONTACT_ID]: { ContactID: CONTACT_ID },
      [other]: { ContactID: other },
    };

    mocks.xeroGet.mockImplementation(async (path: string) => {
      const id = path.split("/").pop() ?? "";
      return { Contacts: [structuredClone(state[id] ?? {})] };
    });
    mocks.xeroPost.mockImplementation(async (path: string, _env: unknown, body: unknown) => {
      const id = path.split("/").pop() ?? "";
      const incoming = (body as { Contacts: XeroContact[] }).Contacts[0] ?? {};
      state = { ...state, [id]: { ...(state[id] ?? {}), ...incoming } };
      return { Contacts: [structuredClone(state[id] ?? {})] };
    });

    await Promise.all([
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "A" }),
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: other, name: "B" }),
    ]);

    expect(state[CONTACT_ID]?.Name).toBe("A");
    expect(state[other]?.Name).toBe("B");
  });

  it("a failed update does not wedge the queue for that contact", async () => {
    installContactStore({ ContactID: CONTACT_ID, Name: "Start" });
    mocks.xeroPost.mockRejectedValueOnce(new Error("Xero 500"));

    await expect(
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "Fails" }),
    ).rejects.toThrow();

    // The next update for the same contact must still run.
    await expect(
      dispatchToolCall(makeEnv(), "update_contact", { contact_id: CONTACT_ID, name: "Succeeds" }),
    ).resolves.toContain("Succeeds");
  });
});
