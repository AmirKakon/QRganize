const { app, functions, logger } = require("../../../setup");
const ItemService = require("../../Services/Items");
const ContainerService = require("../../Services/Containers");
const LotService = require("../../Services/Lots");
const AreaService = require("../../Services/Areas");
const { isAccessToken, authChallenge } = require("../McpOAuth");

// A hosted Model Context Protocol (MCP) endpoint.
//
// Speaks the MCP "Streamable HTTP" transport in its stateless / JSON-response
// mode: every call is a self-contained JSON-RPC 2.0 POST that returns a single
// JSON response (no long-lived SSE stream). That fits Cloud Functions gen1,
// which buffers responses and can't hold a stream open. Tools call the internal
// services directly (no self-HTTP round-trip).

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "qrganize", version: require("../../../package.json").version };

// ---- helpers ----------------------------------------------------------------
const norm = (s) => (s || "").trim().toLowerCase();
// An item answers to its name and its alternate names (e.g. the Hebrew text
// receipts print); containers just have a name.
const namesOf = (x) => [x.name, ...(x.aliases || [])].map(norm).filter(Boolean);
const matchesName = (x, query) => namesOf(x).some((n) => n.includes(norm(query)));

// Pick exactly one item or container for an action: an id or barcode wins,
// then a unique exact name/alternate name, then a unique partial match. A name
// that matches several (e.g. "chicken" -> eight items) is an error listing
// them, so the assistant asks which one instead of silently picking the first.
const findByName = (list, name) => {
  const n = norm(name);
  if (!n) return null;
  const byId = list.find(
    (x) => String(x.id) === String(name) || (x.barcodes || []).includes(String(name)),
  );
  if (byId) return byId;
  const exact = list.filter((x) => namesOf(x).includes(n));
  if (exact.length === 1) return exact[0];
  const matches = exact.length ? exact : list.filter((x) =>
    namesOf(x).some((xn) => xn.includes(n) || n.includes(xn)),
  );
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  throw new Error(
    `"${name}" matches ${matches.length} entries: ` +
    matches.slice(0, 10).map((x) => `${x.name} (id ${x.id})`).join("; ") +
    ". Ask the user which one they mean, then retry with its exact name or id.",
  );
};

// Ranked matches for a name/barcode, best first — for LLM disambiguation.
const candidates = (list, name) => {
  const n = norm(name);
  if (!n) return [];
  const scored = [];
  for (const x of list) {
    let score = 0;
    if (String(x.id) === String(name) || (x.barcodes || []).includes(name)) score = 100;
    for (const xn of namesOf(x)) {
      if (xn === n) score = Math.max(score, 100);
      else if (xn.startsWith(n)) score = Math.max(score, 80);
      else if (xn.includes(n)) score = Math.max(score, 60);
      else if (n.includes(xn)) score = Math.max(score, 40);
    }
    if (score > 0) scored.push({ score, item: x });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.item);
};

// Items with lot-derived quantity + earliest expiry + their lots (mirrors the
// enrichment the REST getAll controller does).
const enrichedItems = async () => {
  const { items } = await ItemService.getAllItems();
  const allLots = await LotService.getAllLots();
  const byItem = {};
  for (const lot of allLots) {
    (byItem[lot.itemId] = byItem[lot.itemId] || []).push(lot);
  }
  return (items || []).map((it) => {
    const lots = byItem[it.id] || [];
    const quantity = lots.reduce((s, l) => s + (l.quantity || 0), 0);
    const dates = lots.map((l) => l.expirationDate).filter(Boolean).sort();
    return { ...it, quantity, expirationDate: dates[0] || null, lots };
  });
};

const containersList = async () =>
  (await ContainerService.getAllContainers()).containers || [];

const toDate = (d) => (d ? `${d}T00:00:00+00:00` : null);

const newNumericId = () => String(Math.floor(1e9 + Math.random() * 9e9));

// Exact name or id only — used for destructive actions so a fuzzy match can
// never delete or merge the wrong record.
const exactBy = (list, name) =>
  list.find((x) => norm(x.name) === norm(name) || String(x.id) === String(name)) || null;

const areasList = async () => (await AreaService.getAllAreas()).areas || [];

// Resolves an area name to its id. Empty/"none" means no area (null).
const areaIdFor = async (name) => {
  if (!name || norm(name) === "none") return { id: null };
  const area = findByName(await areasList(), name);
  return area ? { id: area.id } : { error: `No area matching "${name}".` };
};

// ---- tools ------------------------------------------------------------------
const TOOLS = [
  {
    name: "search_items",
    description:
      "Search the inventory by name or alternate name, optionally only items " +
      "with a tag (see list_tags). Omit both to list everything. Returns id, " +
      "name, aliases, tags, price, quantity, expirationDate and shopping-list flag.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name to search for" },
        tag: { type: "string", description: "Only items with this tag, e.g. \"meal prep\"" },
      },
    },
    handler: async ({ query, tag }) => {
      const items = await enrichedItems();
      const filtered = items.filter((i) =>
        (!query || matchesName(i, query)) &&
        (!tag || (i.tags || []).includes(norm(tag))),
      );
      return filtered.map((i) => ({
        id: i.id,
        name: i.name,
        aliases: i.aliases || [],
        tags: i.tags || [],
        price: i.price,
        quantity: i.quantity,
        expirationDate: i.expirationDate,
        onShoppingList: !!i.shoppingList,
      }));
    },
  },
  {
    name: "resolve_item",
    description:
      "Resolve a vague item name to concrete items, best match first. Use to " +
      "DISAMBIGUATE before consuming/finishing when a name could match several " +
      "items (e.g. 'milk'). Returns id, name, quantity so you can ask which.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Item name or barcode" } },
      required: ["name"],
    },
    handler: async ({ name }) => {
      const matches = candidates(await enrichedItems(), name);
      if (matches.length === 0) return `No item matches "${name}".`;
      return matches.slice(0, 10).map((i) => ({
        id: i.id,
        name: i.name,
        aliases: i.aliases || [],
        tags: i.tags || [],
        quantity: i.quantity,
        onShoppingList: !!i.shoppingList,
      }));
    },
  },
  {
    name: "get_item_stock",
    description:
      "Get how much of an item is in stock and where: total quantity plus each " +
      "batch's container and expiration date. Matches by name or id.",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "Item name or id" } },
      required: ["item"],
    },
    handler: async ({ item }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      const nameById = new Map((await containersList()).map((c) => [c.id, c.name]));
      return {
        id: it.id,
        name: it.name,
        aliases: it.aliases || [],
        tags: it.tags || [],
        quantity: it.quantity || 0,
        batches: (it.lots || []).map((l) => ({
          lotId: l.id,
          container: l.containerId ?
            nameById.get(l.containerId) || l.containerId :
            "Unassigned",
          quantity: l.quantity,
          expirationDate: l.expirationDate,
        })),
      };
    },
  },
  {
    name: "find_item_location",
    description:
      "Find where an item is stored — each matching item and the containers it " +
      "lives in. Answers 'where are the X?'.",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "Item name to locate" } },
      required: ["item"],
    },
    handler: async ({ item }) => {
      const items = (await enrichedItems()).filter((i) =>
        matchesName(i, item),
      );
      if (items.length === 0) return `No item found matching "${item}".`;
      const nameById = new Map((await containersList()).map((c) => [c.id, c.name]));
      return items.map((m) => {
        const byContainer = {};
        for (const lot of m.lots || []) {
          const label = lot.containerId ?
            nameById.get(lot.containerId) || lot.containerId :
            "Unassigned";
          byContainer[label] = (byContainer[label] || 0) + (lot.quantity || 0);
        }
        const locations = Object.entries(byContainer).map(([c, q]) => `${c} (${q})`);
        return { item: m.name, locations: locations.length ? locations : ["(no stock)"] };
      });
    },
  },
  {
    name: "list_containers",
    description: "List all containers (storage boxes/bins) with ids and names.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => (await containersList()).map((c) => ({ id: c.id, name: c.name })),
  },
  {
    name: "get_container_contents",
    description: "List the items inside a container, given its name or id.",
    inputSchema: {
      type: "object",
      properties: {
        container: { type: "string", description: "Container name or id" },
      },
      required: ["container"],
    },
    handler: async ({ container }) => {
      const c = findByName(await containersList(), container);
      if (!c) return `No container found matching "${container}".`;
      const contents = [];
      for (const it of await enrichedItems()) {
        for (const lot of it.lots || []) {
          if (lot.containerId === c.id) {
            contents.push({
              name: it.name,
              quantity: lot.quantity,
              expirationDate: lot.expirationDate,
            });
          }
        }
      }
      return { container: c.name, contents };
    },
  },
  {
    name: "get_expiring_soon",
    description:
      "List batches expiring within N days (default 30), soonest first. " +
      "Includes already-expired batches (negative daysLeft).",
    inputSchema: {
      type: "object",
      properties: { days: { type: "number", description: "Window in days (default 30)" } },
    },
    handler: async ({ days }) => {
      const win = typeof days === "number" ? days : 30;
      const now = Date.now();
      const cutoff = now + win * 86400000;
      const nameById = new Map((await containersList()).map((c) => [c.id, c.name]));
      const batches = [];
      for (const it of await enrichedItems()) {
        for (const lot of it.lots || []) {
          if (!lot.expirationDate) continue;
          const exp = Date.parse(lot.expirationDate);
          if (isNaN(exp) || exp > cutoff) continue;
          batches.push({
            name: it.name,
            container: lot.containerId ?
              nameById.get(lot.containerId) || lot.containerId :
              "Unassigned",
            quantity: lot.quantity,
            expirationDate: lot.expirationDate,
            daysLeft: Math.ceil((exp - now) / 86400000),
            _exp: exp,
          });
        }
      }
      batches.sort((a, b) => a._exp - b._exp);
      return batches.map(({ _exp, ...b }) => b);
    },
  },
  {
    name: "get_shopping_list",
    description:
      "Return the current shopping list (items flagged to buy) with an " +
      "estimated total.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const list = (await enrichedItems()).filter((i) => i.shoppingList);
      const total = list.reduce(
        (s, i) => s + (parseFloat(i.price) || 0) * (i.quantity > 0 ? i.quantity : 1),
        0,
      );
      return {
        items: list.map((i) => ({ name: i.name, price: i.price, quantity: i.quantity })),
        estimatedTotal: Number(total.toFixed(2)),
      };
    },
  },
  {
    name: "consume_item",
    description:
      "Record that the user USED some of an item — decrements stock by whole " +
      "units, soonest-to-expire batch first (FEFO). Default amount 1. For 'I " +
      "used/ate X' and recipe deduction. Disambiguate a vague name with " +
      "resolve_item first. Returns remaining quantity.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        amount: { type: "number", description: "Whole units to use (default 1)" },
      },
      required: ["item"],
    },
    handler: async ({ item, amount }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      const n = typeof amount === "number" && amount > 0 ? Math.floor(amount) : 1;
      const res = await ItemService.consume(it.id, n);
      return `Used ${res.used} ${it.name}. ${res.quantity} left in stock.`;
    },
  },
  {
    name: "finish_item",
    description:
      "Mark an item fully used up — clears ALL its stock (every batch) but keeps " +
      "the item so it can be re-added or put on the shopping list. For 'I " +
      "finished the X'. Disambiguate with resolve_item.",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "Item name or id" } },
      required: ["item"],
    },
    handler: async ({ item }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      await ItemService.finish(it.id);
      return `Finished "${it.name}" — stock cleared to 0.`;
    },
  },
  {
    name: "create_item",
    description:
      "Create a new inventory item by name (for one-off items not scanned from " +
      "a receipt). Optionally attach an image and stock it in a container with a " +
      "quantity and expiry (YYYY-MM-DD). If it already exists, use " +
      "add_item_to_container (and set_item_image) instead.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Item name" },
        price: { type: "string", description: "Optional price" },
        image: {
          type: "string",
          description:
            "Optional image: an http(s) URL or a base64 data-URL " +
            "(data:image/...;base64,...). A URL is strongly preferred.",
        },
        container: { type: "string", description: "Optional container to stock it in" },
        quantity: { type: "number", description: "Optional quantity (default 1)" },
        expirationDate: { type: "string", description: "Optional YYYY-MM-DD" },
        aliases: {
          type: "array",
          items: { type: "string" },
          description: "Optional alternate names, e.g. the Hebrew text a receipt prints " +
            "(search and the receipt scanner match these too)",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags (groups) such as \"chicken\" or \"meal prep\"; reuse existing ones from list_tags",
        },
      },
      required: ["name"],
    },
    handler: async ({ name, price, image, container, quantity, expirationDate, aliases, tags }) => {
      const created = await ItemService.createItem(
        name, String(price ?? "0"), image ?? null, false, null,
        Array.isArray(aliases) ? aliases : [],
        Array.isArray(tags) ? tags : [],
      );
      const itemId = created && created.itemId;
      let note = `Created item "${name}"${image ? " with image" : ""}.`;
      if (container && itemId) {
        const c = findByName(await containersList(), container);
        if (!c) {
          note += ` (No container "${container}" found — left unstocked.)`;
        } else {
          const qty = typeof quantity === "number" ? quantity : 1;
          await LotService.addLot(itemId, c.id, qty, toDate(expirationDate));
          await ItemService.rememberStock(itemId, c.id, toDate(expirationDate));
          note += ` Stocked ${qty} in "${c.name}".`;
        }
      }
      return note;
    },
  },
  {
    name: "list_tags",
    description:
      "List the tags (groups) used on items, with how many items have each — " +
      "e.g. chicken, meal prep, dairy. Use a tag with search_items to list a group.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const counts = {};
      for (const i of await enrichedItems()) {
        for (const t of i.tags || []) counts[t] = (counts[t] || 0) + 1;
      }
      return Object.entries(counts)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([tag, items]) => ({ tag, items }));
    },
  },
  {
    name: "tag_item",
    description:
      "Add and/or remove tags (groups) on an item, e.g. tag a new dish as " +
      "\"meal prep\" and \"chicken\". Tags group items for browsing; they are " +
      "not names (use add_item_names for those). Reuse existing tags from list_tags.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        add: { type: "array", items: { type: "string" }, description: "Tags to add" },
        remove: { type: "array", items: { type: "string" }, description: "Tags to remove" },
      },
      required: ["item"],
    },
    handler: async ({ item, add, remove }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      const drop = new Set([].concat(remove || []).map((t) => norm(t)));
      const next = [...(it.tags || []), ...[].concat(add || [])].filter((t) => !drop.has(norm(t)));
      const saved = await ItemService.setItemTags(it.id, next);
      return `"${it.name}" tags: ${saved.length ? saved.join(", ") : "(none)"}.`;
    },
  },
  {
    name: "add_item_names",
    description:
      "Teach an existing item extra names it should also answer to — e.g. the " +
      "Hebrew or abbreviated text a receipt prints for an item named in English, " +
      "or a nickname the user uses. Search, resolve and the receipt scanner match " +
      "these names afterwards. Names it already has are skipped.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        names: { type: "array", items: { type: "string" }, description: "Names to add" },
      },
      required: ["item", "names"],
    },
    handler: async ({ item, names }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      const added = await ItemService.addAliasesToItem(it.id, Array.isArray(names) ? names : [names]);
      return added.length ?
        `"${it.name}" now also answers to: ${added.join(", ")}.` :
        `"${it.name}" already has those names.`;
    },
  },
  {
    name: "set_item_image",
    description:
      "Set (or replace) the photo on an existing item. Provide the item by name " +
      "or id and an image as an http(s) URL or a base64 data-URL " +
      "(data:image/...;base64,...). A URL is strongly preferred — base64 is " +
      "large. Use with create_item's image arg to add photos to one-off items.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        image: {
          type: "string",
          description: "http(s) URL or base64 data-URL of the image",
        },
      },
      required: ["item", "image"],
    },
    handler: async ({ item, image }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      if (typeof image !== "string" || !image.trim()) {
        return "Please provide an image URL or base64 data-URL.";
      }
      await ItemService.setImage(it.id, image);
      return `Set the image on "${it.name}".`;
    },
  },
  {
    name: "add_item_to_container",
    description:
      "Add stock of an EXISTING item into a container as a batch (both by " +
      "name). Optionally set quantity and expiration date (YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name" },
        container: { type: "string", description: "Container name" },
        quantity: { type: "number", description: "Quantity (default 1)" },
        expirationDate: { type: "string", description: "Optional YYYY-MM-DD" },
      },
      required: ["item", "container"],
    },
    handler: async ({ item, container, quantity, expirationDate }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}". Create it first.`;
      const c = findByName(await containersList(), container);
      if (!c) return `No container found matching "${container}".`;
      const qty = typeof quantity === "number" ? quantity : 1;
      await LotService.addLot(it.id, c.id, qty, toDate(expirationDate));
      await ItemService.rememberStock(it.id, c.id, toDate(expirationDate));
      return `Added ${qty} ${it.name} to "${c.name}".`;
    },
  },
  {
    name: "add_to_shopping_list",
    description:
      "Add an item to the shopping list. If an item with that name exists it's " +
      "flagged; otherwise a new item is created and flagged.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name" },
        price: { type: "string", description: "Optional price for a new item" },
      },
      required: ["item"],
    },
    handler: async ({ item, price }) => {
      const existing = findByName(await enrichedItems(), item);
      if (existing) {
        await ItemService.setShoppingList(existing.id, true);
        return `Added existing item "${existing.name}" to the shopping list.`;
      }
      await ItemService.createItem(item, String(price ?? "0"), null, true, null);
      return `Created "${item}" and added it to the shopping list.`;
    },
  },
  {
    name: "update_item",
    description:
      "Rename an item and/or change its price. Matches by name or id. Pass only the fields to change.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        name: { type: "string", description: "New name" },
        price: { type: "string", description: "New price" },
      },
      required: ["item"],
    },
    handler: async ({ item, name, price }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      if (name === undefined && price === undefined) {
        return "Nothing to change — give a name and/or a price.";
      }
      const updated = await ItemService.updateItem(
        it.id,
        name ?? it.name,
        price !== undefined ? String(price) : it.price,
        it.image ?? null,
        !!it.shoppingList,
      );
      return updated ? `Updated "${it.name}".` : `Couldn't update "${it.name}".`;
    },
  },
  {
    name: "delete_item",
    description:
      "PERMANENTLY delete an item and all of its stock. Irreversible — confirm with " +
      "the user first. Requires the exact item name or id (use resolve_item to find it).",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "Exact item name or id" } },
      required: ["item"],
    },
    handler: async ({ item }) => {
      const it = exactBy(await enrichedItems(), item);
      if (!it) return `No exact match for "${item}". Use resolve_item and pass the exact name or id.`;
      const deleted = await ItemService.deleteItem(it.id);
      return deleted ? `Deleted "${it.name}" and its stock.` : `Couldn't delete "${it.name}".`;
    },
  },
  {
    name: "remove_from_shopping_list",
    description:
      "Take an item off the shopping list without deleting it from inventory.",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "Item name or id" } },
      required: ["item"],
    },
    handler: async ({ item }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      await ItemService.setShoppingList(it.id, false);
      return `Removed "${it.name}" from the shopping list.`;
    },
  },
  {
    name: "update_stock",
    description:
      "Edit one stock batch: set its quantity (0 removes it), move it to another " +
      "container (or 'none'), or change its expiry (YYYY-MM-DD; empty clears it). " +
      "Get lotId from get_item_stock.",
    inputSchema: {
      type: "object",
      properties: {
        lotId: { type: "string", description: "Batch id from get_item_stock" },
        quantity: { type: "number", description: "New whole-unit quantity (0 removes the batch)" },
        container: { type: "string", description: "Container name or id, or 'none'" },
        expirationDate: { type: "string", description: "YYYY-MM-DD, or empty to clear" },
      },
      required: ["lotId"],
    },
    handler: async ({ lotId, quantity, container, expirationDate }) => {
      const fields = {};
      if (quantity !== undefined) fields.quantity = Math.floor(Number(quantity));
      if (container !== undefined) {
        if (!norm(container) || norm(container) === "none") {
          fields.containerId = null;
        } else {
          const c = findByName(await containersList(), container);
          if (!c) return `No container found matching "${container}".`;
          fields.containerId = c.id;
        }
      }
      if (expirationDate !== undefined) {
        fields.expirationDate = expirationDate ? toDate(expirationDate) : null;
      }
      if (Object.keys(fields).length === 0) return "Nothing to change.";
      const result = await LotService.updateLot(lotId, fields);
      return result.deleted ? "Batch quantity is 0, so the batch was removed." : "Batch updated.";
    },
  },
  {
    name: "delete_stock",
    description:
      "Remove one stock batch entirely (e.g. it was thrown out). Get lotId from " +
      "get_item_stock. To clear every batch of an item use finish_item.",
    inputSchema: {
      type: "object",
      properties: { lotId: { type: "string", description: "Batch id from get_item_stock" } },
      required: ["lotId"],
    },
    handler: async ({ lotId }) => {
      await LotService.deleteLot(lotId);
      return "Batch removed.";
    },
  },
  {
    name: "add_barcode",
    description:
      "Attach an extra barcode to an item so scanning that package finds it.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        barcode: { type: "string", description: "Barcode digits" },
      },
      required: ["item", "barcode"],
    },
    handler: async ({ item, barcode }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      const added = await ItemService.addBarcodeToItem(it.id, barcode);
      return added ?
        `Added barcode ${barcode} to "${it.name}".` :
        `Barcode ${barcode} wasn't added (too short, or it's already the item's own id).`;
    },
  },
  {
    name: "remove_barcode",
    description: "Remove an extra barcode from an item (not its primary id).",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", description: "Item name or id" },
        barcode: { type: "string", description: "Barcode digits to remove" },
      },
      required: ["item", "barcode"],
    },
    handler: async ({ item, barcode }) => {
      const it = findByName(await enrichedItems(), item);
      if (!it) return `No item found matching "${item}".`;
      await ItemService.removeBarcodeFromItem(it.id, barcode);
      return `Removed barcode ${barcode} from "${it.name}".`;
    },
  },
  {
    name: "merge_items",
    description:
      "Merge one item INTO another: all its stock, barcodes and tags move to the " +
      "target, then the source item is deleted. Irreversible — confirm first. Both " +
      "must be exact names or ids.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Exact name or id of the item to fold away" },
        target: { type: "string", description: "Exact name or id of the item to keep" },
      },
      required: ["source", "target"],
    },
    handler: async ({ source, target }) => {
      const list = await enrichedItems();
      const from = exactBy(list, source);
      if (!from) return `No exact match for source "${source}".`;
      const into = exactBy(list, target);
      if (!into) return `No exact match for target "${target}".`;
      if (from.id === into.id) return "Source and target are the same item.";
      const res = await ItemService.mergeItems(from.id, into.id);
      return `Merged "${from.name}" into "${into.name}" (${res.movedLots} stock batch(es) moved).`;
    },
  },
  {
    name: "create_container",
    description: "Create a storage container (box, shelf, fridge…), optionally in an area.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Container name" },
        area: { type: "string", description: "Optional area name" },
      },
      required: ["name"],
    },
    handler: async ({ name, area }, ctx) => {
      const a = await areaIdFor(area);
      if (a.error) return a.error;
      const created = await ContainerService.createContainer(
        name, null, ctx.uuid, newNumericId(), a.id,
      );
      return `Created container "${name}" (id ${created.containerId}).`;
    },
  },
  {
    name: "update_container",
    description:
      "Rename a container and/or move it to an area (area 'none' clears it). " +
      "Matches by name or id.",
    inputSchema: {
      type: "object",
      properties: {
        container: { type: "string", description: "Container name or id" },
        name: { type: "string", description: "New name" },
        area: { type: "string", description: "Area name, or 'none'" },
      },
      required: ["container"],
    },
    handler: async ({ container, name, area }, ctx) => {
      const c = findByName(await containersList(), container);
      if (!c) return `No container found matching "${container}".`;
      let areaId = c.areaId ?? null;
      if (area !== undefined) {
        const a = await areaIdFor(area);
        if (a.error) return a.error;
        areaId = a.id;
      }
      const ok = await ContainerService.updateContainer(
        c.id, name ?? c.name, c.image ?? null, c.userId ?? ctx.uuid, areaId,
      );
      return ok ? `Updated container "${c.name}".` : `Couldn't update "${c.name}".`;
    },
  },
  {
    name: "delete_container",
    description:
      "PERMANENTLY delete a container and all stock batches stored in it. The items " +
      "themselves are kept. Irreversible — confirm first. Exact name or id.",
    inputSchema: {
      type: "object",
      properties: { container: { type: "string", description: "Exact container name or id" } },
      required: ["container"],
    },
    handler: async ({ container }) => {
      const c = exactBy(await containersList(), container);
      if (!c) return `No exact match for container "${container}".`;
      const deleted = await ContainerService.deleteContainer(c.id);
      return deleted ? `Deleted container "${c.name}".` : `Couldn't delete "${c.name}".`;
    },
  },
  {
    name: "list_areas",
    description: "List storage areas (e.g. Kitchen, Storage Room) with their ids.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => (await areasList()).map((a) => ({ id: a.id, name: a.name })),
  },
  {
    name: "create_area",
    description: "Create a storage area (e.g. Kitchen, Garage).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Area name" } },
      required: ["name"],
    },
    handler: async ({ name }) => {
      await AreaService.createArea(name);
      return `Created area "${name}".`;
    },
  },
  {
    name: "rename_area",
    description: "Rename a storage area. Matches by name or id.",
    inputSchema: {
      type: "object",
      properties: {
        area: { type: "string", description: "Area name or id" },
        name: { type: "string", description: "New name" },
      },
      required: ["area", "name"],
    },
    handler: async ({ area, name }) => {
      const a = findByName(await areasList(), area);
      if (!a) return `No area matching "${area}".`;
      const ok = await AreaService.updateArea(a.id, name);
      return ok ? `Renamed area to "${name}".` : `Couldn't rename "${a.name}".`;
    },
  },
  {
    name: "delete_area",
    description:
      "Delete a storage area. Its containers are kept and become unassigned. " +
      "Exact name or id.",
    inputSchema: {
      type: "object",
      properties: { area: { type: "string", description: "Exact area name or id" } },
      required: ["area"],
    },
    handler: async ({ area }) => {
      const a = exactBy(await areasList(), area);
      if (!a) return `No exact match for area "${area}".`;
      await AreaService.deleteArea(a.id);
      return `Deleted area "${a.name}". Its containers are now unassigned.`;
    },
  },
];

const handlers = Object.fromEntries(TOOLS.map((t) => [t.name, t.handler]));
const toolList = TOOLS.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}));

// ---- JSON-RPC dispatch ------------------------------------------------------
// Returns a JSON-RPC response object, or null for notifications (no reply).
const handleRpc = async (msg, ctx) => {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  try {
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: toolList });
      case "tools/call": {
        const handler = handlers[params && params.name];
        if (!handler) {
          return ok({
            content: [{ type: "text", text: `Unknown tool: ${params && params.name}` }],
            isError: true,
          });
        }
        try {
          const out = await handler((params && params.arguments) || {}, ctx);
          const textOut = typeof out === "string" ? out : JSON.stringify(out, null, 2);
          return ok({ content: [{ type: "text", text: textOut }] });
        } catch (error) {
          logger.error(`MCP tool ${params.name} failed`, error);
          return ok({
            content: [{ type: "text", text: `Error: ${error.message}` }],
            isError: true,
          });
        }
      }
      default:
        // Notifications (e.g. notifications/initialized) get no response.
        if (isNotification) return null;
        return err(-32601, `Method not found: ${method}`);
    }
  } catch (error) {
    if (isNotification) return null;
    return err(-32603, error.message || "Internal error");
  }
};

// ---- HTTP endpoint ----------------------------------------------------------
app.post("/api/mcp", async (req, res) => {
  // Optional shared-secret gate: set `mcp.key` in functions config to require
  // `Authorization: Bearer <key>` (JARVIS) or an OAuth access token from
  // ../McpOAuth (Gemini, claude.ai). Left open if unset (matches the rest of
  // the API today) — set it before exposing the endpoint to a remote LLM.
  const cfg = functions.config().mcp || {};
  const authorization = req.headers["authorization"];
  if (cfg.key && authorization !== `Bearer ${cfg.key}` && !isAccessToken(authorization)) {
    res.set("WWW-Authenticate", authChallenge(req));
    return res.status(401).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: "Unauthorized" },
    });
  }

  const ctx = { uuid: req.headers["uuid"] || "mcp-client" };
  try {
    const body = req.body;
    if (Array.isArray(body)) {
      const out = [];
      for (const m of body) {
        const r = await handleRpc(m, ctx);
        if (r) out.push(r);
      }
      return out.length ? res.json(out) : res.status(202).end();
    }
    const r = await handleRpc(body, ctx);
    return r ? res.json(r) : res.status(202).end();
  } catch (error) {
    logger.error("MCP request failed", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      });
    }
  }
});

// Stateless server: no long-lived SSE stream / session resumption.
app.get("/api/mcp", (req, res) =>
  res.status(405).json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32000, message: "Method not allowed. Use POST (JSON-RPC)." },
  }),
);

module.exports = { app };
