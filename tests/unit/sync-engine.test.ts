import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AppDatabase } from "../../src/db/database";
import { discardPending, setSyncTracking } from "../../src/db/sync-tracking";
import {
  SYNC_CLIENT_VERSION,
  checkDeviceOwnership,
  classify,
  disableSync,
  enableSync,
  ensureSync,
  runSync,
} from "../../src/features/sync/sync-engine";
import { decodeRecord, encodeRecord } from "../../src/features/sync/sync-records";
import { DEFAULT_CATEGORIES, defaultCategoryId } from "../../src/features/categories/defaults";

type Row = Record<string, unknown>;

/**
 * Faux serveur sync_records : `sync_push_v2` applique « le plus récent gagne » comme la fonction SQL,
 * et la lecture renvoie les lignes modifiées après le curseur, comme la requête PostgREST.
 */
/** `legacy` : serveur sans la migration 0006 (seule l'ancienne fonction sync_push existe). */
function fakeServer(initial: Row[] = [], minClientVersion = 2, legacy = false) {
  const rows = new Map<string, Row>();
  let tick = 0;
  const stamp = () => new Date(Date.parse("2030-01-01T00:00:00.000Z") + ++tick * 1000).toISOString();
  // Une ligne fournie avec son changed_at le garde (lignes d'un même envoi : même date serveur).
  for (const row of initial) rows.set(`${row.table_name}|${row.record_id}`, { ...row, changed_at: row.changed_at ?? stamp() });
  const pushes: Row[][] = [];

  const client = {
    rpc: vi.fn(async (fn: string, args: { p_records: Row[]; p_client_version?: number }) => {
      const available = legacy ? "sync_push" : "sync_push_v2";
      if (fn !== available) return { data: null, error: { code: "PGRST202", message: "function not found" } };
      if (!legacy && (args.p_client_version ?? 0) < minClientVersion) {
        return { data: null, error: { code: "P0001", message: "client outdated" } };
      }
      pushes.push(args.p_records);
      for (const incoming of args.p_records) {
        const key = `${incoming.table_name}|${incoming.record_id}`;
        const current = rows.get(key);
        if (current && Date.parse(String(incoming.updated_at)) <= Date.parse(String(current.updated_at))) continue;
        rows.set(key, { ...incoming, changed_at: stamp() });
      }
      return { data: args.p_records.length, error: null };
    }),
    from: vi.fn(() => ({
      select: (_columns: string, options?: { head?: boolean }) => {
        if (options?.head) return Promise.resolve({ count: rows.size, error: null });
        // Position (changed_at, table_name, record_id) après laquelle lire, comme la requête PostgREST.
        let after: [string, string, string] = ["", "", ""];
        const position = (row: Row): [string, string, string] => [
          String(row.changed_at),
          String(row.table_name),
          String(row.record_id),
        ];
        const compare = (a: [string, string, string], b: [string, string, string]): number =>
          a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]);
        const builder = {
          gt: (_column: string, value: string) => {
            after = [value, "￿", "￿"];
            return builder;
          },
          or: (filter: string) => {
            const values = [...filter.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? "");
            // Dernière clause : changed_at, table_name, record_id de la dernière ligne lue.
            after = [values[3] ?? "", values[4] ?? "", values[5] ?? ""];
            return builder;
          },
          order: () => builder,
          limit: async (n: number) => ({
            data: [...rows.values()]
              .filter((row) => compare(position(row), after) > 0)
              .sort((a, b) => compare(position(a), position(b)))
              .slice(0, n),
            error: null,
          }),
        };
        return builder;
      },
    })),
  };
  return { client: client as unknown as SupabaseClient, rows, pushes };
}

const USER = "22222222-2222-4222-8222-222222222222";

/** Réconciliation : enregistrement sans binaire, adapté aux tests du moteur (IndexedDB de test ne garde pas les Blob). */
function recon(id: string, updatedAt: string, memo = "test") {
  return {
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    walletId: "44444444-4444-4444-8444-444444444444",
    date: "2026-01-02T00:00:00.000Z",
    realBalance: 100,
    computedBalance: 90,
    adjustment: 10,
    memo,
  };
}

/** Pièce jointe avec binaire : utilisée seulement par le test de codage (vrai Blob). */
function attachment(id: string, updatedAt: string, text = "abc") {
  return {
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    mime: "text/plain",
    name: "note.txt",
    size: text.length,
    blob: new Blob([text], { type: "text/plain" }),
  };
}

let db: AppDatabase;

beforeEach(() => {
  db = new AppDatabase(`sync-test-${Math.random().toString(36).slice(2)}`);
});

afterEach(async () => {
  setSyncTracking(false);
  discardPending();
  db.close();
  await db.delete();
});

describe("codage des enregistrements", () => {
  it("encode une pièce jointe en base64 et la restitue à l'identique", async () => {
    const record = attachment("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z", "bonjour");
    const encoded = await encodeRecord("attachments", record as unknown as Record<string, unknown>);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(encoded.data).not.toHaveProperty("blob");
    expect(typeof encoded.data.blobBase64).toBe("string");

    const decoded = await decodeRecord("attachments", encoded.data);
    expect(decoded).toBeDefined();
    const blob = decoded?.blob as Blob;
    expect(await blob.text()).toBe("bonjour");
  });

  it("refuse une donnée qui ne respecte pas le schéma de sa table", async () => {
    expect(await decodeRecord("attachments", { id: "pas-un-uuid" })).toBeUndefined();
  });
});

describe("envoi et réception", () => {
  it("envoie une modification locale puis vide la file", async () => {
    const server = fakeServer();
    await enableSync(server.client, USER, "merge", db);

    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    const report = await runSync(server.client, db);

    expect(report.pushed).toBe(1);
    expect(await db.syncOutbox.count()).toBe(0);
    const row = server.rows.get("reconciliations|33333333-3333-4333-8333-333333333333");
    expect(row?.deleted).toBe(false);
    expect((row?.data as Row).memo).toBe("test");
  });

  it("envoie une suppression sous forme de pierre tombale", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const server = fakeServer();
    await enableSync(server.client, USER, "merge", db);
    await db.reconciliations.put(recon(id, "2026-01-02T00:00:00.000Z"));
    await runSync(server.client, db);

    await db.reconciliations.delete(id);
    await runSync(server.client, db);

    expect(server.rows.get(`reconciliations|${id}`)?.deleted).toBe(true);
    expect(await db.reconciliations.count()).toBe(0);
  });

  it("reçoit les changements distants sans les renvoyer (pas d'écho)", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    const remote = recon(id, "2026-01-05T00:00:00.000Z", "distant");
    const categoryId = "55555555-5555-4555-8555-555555555555";
    // Une catégorie personnelle et pas de réglages : aucune catégorie par défaut n'est ajoutée ni fusionnée.
    const server = fakeServer([
      {
        table_name: "reconciliations",
        record_id: id,
        updated_at: "2026-01-05T00:00:00.000Z",
        deleted: false,
        data: remote,
      },
      {
        table_name: "categories",
        record_id: categoryId,
        updated_at: "2026-01-04T00:00:00.000Z",
        deleted: false,
        data: {
          id: categoryId,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-04T00:00:00.000Z",
          name: "Projet perso",
          kind: "expense",
          icon: "📦",
          color: "#64748b",
          sortOrder: 0,
        },
      },
    ]);

    await enableSync(server.client, USER, "remote", db);

    expect(await db.reconciliations.get(id)).toBeDefined();
    expect(await db.syncOutbox.count()).toBe(0);
    expect(server.pushes.flat()).toHaveLength(0);
  });

  it("récupère toutes les lignes quand une page se termine au milieu d'un même envoi (même changed_at)", async () => {
    // Retour de consultation : tout le compte est relu. Des centaines de lignes partagent la date du même envoi.
    const sameInstant = "2030-06-01T10:00:00.123456+00:00";
    const initial: Row[] = Array.from({ length: 1200 }, (_, i) => {
      const id = `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`;
      return {
        table_name: "reconciliations",
        record_id: id,
        updated_at: "2026-01-05T00:00:00.000Z",
        deleted: false,
        data: recon(id, "2026-01-05T00:00:00.000Z"),
        changed_at: i < 700 ? sameInstant : "2030-06-01T10:00:01.000000+00:00",
      };
    });
    const server = fakeServer(initial);

    await enableSync(server.client, USER, "remote", db);

    expect(await db.reconciliations.count()).toBe(1200);
  });

  it("ne supprime pas un enregistrement modifié localement après la suppression distante", async () => {
    const id = "55555555-5555-4555-8555-555555555555";
    const server = fakeServer([
      {
        table_name: "reconciliations",
        record_id: id,
        updated_at: "2026-01-02T00:00:00.000Z",
        deleted: true,
        data: null,
      },
    ]);
    await db.reconciliations.put(recon(id, "2026-01-09T00:00:00.000Z"));
    // Les données locales appartiennent déjà à ce compte : la fusion est permise.
    await db.syncState.put({ id: "state", enabled: false, userId: USER });
    setSyncTracking(false);
    await enableSync(server.client, USER, "merge", db);

    expect(await db.reconciliations.get(id)).toBeDefined();
  });

  it("conserve les réglages propres à l'appareil (PIN) quand le compte apporte un thème", async () => {
    const localId = "66666666-6666-4666-8666-666666666666";
    await db.settings.put({
      id: localId,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      baseCurrency: "MGA",
      monthStartDay: 1,
      weekStartDay: 1,
      language: "fr",
      theme: "light",
      pinHash: "hash-local",
      pinSalt: "sel-local",
    });
    const server = fakeServer([
      {
        table_name: "settings",
        record_id: "settings",
        updated_at: "2026-02-01T00:00:00.000Z",
        deleted: false,
        data: {
          id: "77777777-7777-4777-8777-777777777777",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-02-01T00:00:00.000Z",
          baseCurrency: "MGA",
          monthStartDay: 1,
          weekStartDay: 1,
          language: "fr",
          theme: "dark",
        },
      },
    ]);

    await enableSync(server.client, USER, "remote", db);

    const local = await db.settings.get(localId);
    expect(local?.theme).toBe("dark");
    expect(local?.pinHash).toBe("hash-local");
    expect(local?.id).toBe(localId);
    expect(await db.settings.count()).toBe(1);
  });

  it("ne synchronise rien quand la synchro est désactivée", async () => {
    const server = fakeServer();
    await enableSync(server.client, USER, "merge", db);
    await disableSync(db);

    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    const report = await runSync(server.client, db);

    expect(report.pushed).toBe(0);
    expect(await db.syncOutbox.count()).toBe(0);
    // Les catégories par défaut ajoutées à l'activation sont sur le serveur, pas la saisie faite après désactivation.
    expect([...server.rows.keys()].some((key) => key.startsWith("reconciliations|"))).toBe(false);
  });
});

describe("synchronisation du compte connecté", () => {
  it("la première fois fusionne avec la base du compte, ensuite relance seulement", async () => {
    const server = fakeServer();
    await ensureSync(server.client, USER, db);
    expect((await db.syncState.get("state"))?.enabled).toBe(true);

    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    const report = await ensureSync(server.client, USER, db);
    expect(report.pushed).toBe(1);
    expect(server.rows.has("reconciliations|33333333-3333-4333-8333-333333333333")).toBe(true);
  });

  it("un compte initialisé dont les catégories par défaut ont été supprimées les retrouve, et le serveur aussi", async () => {
    const salaryId = defaultCategoryId("income", "Salaire");
    const server = fakeServer([
      {
        table_name: "settings",
        record_id: "settings",
        updated_at: "2026-01-01T00:00:00.000Z",
        deleted: false,
        data: {
          id: "77777777-7777-4777-8777-777777777777",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          baseCurrency: "MGA",
          monthStartDay: 1,
          weekStartDay: 1,
          language: "fr",
          theme: "system",
          defaultCategoriesVersion: 3,
        },
      },
      // Suppression envoyée par une ancienne version de l'app.
      { table_name: "categories", record_id: salaryId, updated_at: "2026-11-07T06:48:07.000Z", deleted: true, data: null },
    ]);
    await ensureSync(server.client, USER, db);

    expect(await db.categories.count()).toBe(DEFAULT_CATEGORIES.length);
    const row = server.rows.get(`categories|${salaryId}`);
    expect(row?.deleted).toBe(false);
    // Au passage suivant, rien n'est recréé ni renvoyé en double.
    await ensureSync(server.client, USER, db);
    expect(await db.categories.count()).toBe(DEFAULT_CATEGORIES.length);
  });

  it("un compte sans réglages (pas encore initialisé) ne reçoit rien de la synchro : l'onboarding s'en charge", async () => {
    const server = fakeServer();
    await ensureSync(server.client, USER, db);
    expect(await db.categories.count()).toBe(0);
  });

  it("hors ligne, aucune catégorie par défaut n'est créée avant la récupération", async () => {
    const server = fakeServer();
    await ensureSync(server.client, USER, db);
    await db.categories.clear();
    const offline = () => {
      throw new Error("Failed to fetch");
    };
    const failing = { rpc: vi.fn(offline), from: vi.fn(offline) } as unknown as SupabaseClient;
    await expect(ensureSync(failing, USER, db)).rejects.toThrow();
    expect(await db.categories.count()).toBe(0);
  });
});

describe("changement de compte sur un appareil", () => {
  it("remet le curseur à zéro et ne relit pas l'historique de l'ancien compte", async () => {
    const server = fakeServer();
    await enableSync(server.client, "A-USER", "merge", db);
    await db.syncState.update("state", { cursor: "2031-01-01T00:00:00.000Z" });

    // Autre compte : pas de fusion, il faut effacer l'appareil après sauvegarde (mode « remote »).
    await enableSync(server.client, "B-USER", "remote", db);

    const state = await db.syncState.get("state");
    expect(state?.userId).toBe("B-USER");
    expect(state?.cursor).not.toBe("2031-01-01T00:00:00.000Z");
  });

  it("signale les données d'un autre compte avant toute synchro", async () => {
    const server = fakeServer();
    await enableSync(server.client, "A-USER", "merge", db);
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    expect(await checkDeviceOwnership("B-USER", db)).toBe("foreign");
    expect(await checkDeviceOwnership("A-USER", db)).toBe("ok");
  });
});

describe("jamais de fusion entre comptes", () => {
  it("refuse la fusion quand les données appartiennent à un autre compte", async () => {
    const server = fakeServer();
    await db.syncState.put({ id: "state", enabled: false, userId: "A-USER" });
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    await expect(enableSync(server.client, "B-USER", "merge", db)).rejects.toMatchObject({ code: "foreign" });
    expect(server.rows.size).toBe(0);
  });

  it("refuse la fusion quand les données n'ont aucun propriétaire", async () => {
    const server = fakeServer();
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    await expect(enableSync(server.client, USER, "merge", db)).rejects.toMatchObject({ code: "foreign" });
    expect(server.rows.size).toBe(0);
  });
});

describe("version minimale du client", () => {
  it("le serveur refuse l'envoi d'une version trop ancienne : rien n'est écrit, l'erreur est « outdated »", async () => {
    const server = fakeServer([], 99);
    await db.syncState.put({ id: "state", enabled: true, userId: USER });
    setSyncTracking(true);
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));

    await expect(runSync(server.client, db)).rejects.toMatchObject({ code: "outdated" });
    expect(server.rows.size).toBe(0);
    // La modification reste en file : elle partira après la mise à jour de l'app.
    expect(await db.syncOutbox.count()).toBe(1);
    expect((await db.syncState.get("state"))?.lastError).toBe("outdated");
  });

  it("classify reconnaît le refus du serveur", () => {
    expect(classify({ code: "P0001", message: "client outdated" }).code).toBe("outdated");
  });

  it("le client envoie sa version de synchro", async () => {
    const server = fakeServer();
    await enableSync(server.client, USER, "merge", db);
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));
    await runSync(server.client, db);
    expect(server.client.rpc).toHaveBeenCalledWith(
      "sync_push_v2",
      expect.objectContaining({ p_client_version: SYNC_CLIENT_VERSION }),
    );
  });
});

describe("remplacement par les données du compte", () => {
  it("vider l'appareil n'envoie aucune suppression, même avec le suivi actif", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const server = fakeServer([
      { table_name: "reconciliations", record_id: id, updated_at: "2026-01-02T00:00:00.000Z", deleted: false, data: recon(id, "2026-01-02T00:00:00.000Z") },
    ]);
    await db.reconciliations.put(recon("44444444-4444-4444-8444-444444444444", "2026-01-03T00:00:00.000Z"));
    // Suivi déjà actif (synchro lancée plus tôt dans la session).
    setSyncTracking(true);

    await enableSync(server.client, USER, "remote", db);

    expect(server.pushes.flat().filter((row) => row.deleted)).toHaveLength(0);
    expect(server.rows.get(`reconciliations|${id}`)?.deleted).toBe(false);
    expect(await db.reconciliations.get(id)).toBeDefined();
  });
});

describe("serveur pas encore migré (0006 non appliquée)", () => {
  it("repli sur l'ancienne fonction : la synchro continue", async () => {
    const server = fakeServer([], 2, true);
    await enableSync(server.client, USER, "merge", db);
    await db.reconciliations.put(recon("33333333-3333-4333-8333-333333333333", "2026-01-02T00:00:00.000Z"));

    const report = await runSync(server.client, db);

    expect(report.pushed).toBe(1);
    expect(server.rows.has("reconciliations|33333333-3333-4333-8333-333333333333")).toBe(true);
    expect(server.client.rpc).toHaveBeenCalledWith("sync_push", expect.anything());
  });
});
