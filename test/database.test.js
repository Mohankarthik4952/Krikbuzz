const assert = require("node:assert/strict");
const test = require("node:test");
const { createStore } = require("../database");

test("disabled demo mode does not seed a match and still persists users", async () => {
  const persistedUsers = [];
  const prisma = {
    $connect: async () => {},
    $disconnect: async () => {},
    user: {
      findMany: async () => [],
      createMany: async ({ data }) => {
        persistedUsers.push(...data);
        return { count: data.length };
      },
    },
    match: {
      findUnique: async () => null,
      findMany: async () => [],
      upsert: async () => {
        throw new Error("Disabled demo mode must not seed a match.");
      },
    },
    $transaction: async (operation) => operation({ user: prisma.user }),
  };
  const store = createStore({ prisma });
  const user = {
    id: "user-id",
    email: "fan@example.test",
    name: "Test Fan",
    role: "fan",
    salt: "test-salt",
    passwordHash: "test-password-hash",
    createdAt: new Date().toISOString(),
  };

  try {
    const state = await store.load();
    assert.deepEqual(state, { users: [], matches: [] });
    await store.persist({ users: [user], matches: [] });
    assert.equal(persistedUsers.length, 1);
    assert.equal(persistedUsers[0].email, user.email);
  } finally {
    await store.disconnect();
  }
});
