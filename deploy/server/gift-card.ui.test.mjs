import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

async function mountGiftCard(bundleCode, payload) {
  const token = "A".repeat(43);
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: `https://console.example.invalid/gift/${token}`,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const document = dom.window.document;
  dom.window.Response = Response;
  dom.window.fetch = async (endpoint) => {
    if (endpoint === `/api/gift/${token}`) {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true, empty: true, raw: "" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const until = async (check) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (check()) return;
      await delay(20);
    }
    throw new Error("GiftCard UI condition timed out");
  };
  dom.window.eval(bundleCode);
  return { dom, document, until };
}

export async function testGiftCardUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = (await fs.readdir(assets)).find((name) => name.endsWith(".js"));
  const bundleCode = await fs.readFile(path.join(assets, bundle), "utf8");

  {
    const { dom, document, until } = await mountGiftCard(bundleCode, {
      email: "alice@example.invalid",
      password: "Password123!",
      totpSecret: "",
      hasMailbox: false,
      mailMode: null,
      externalMailUrl: null,
      promoLabel: "Plus 正价账号",
      proxyCountry: "US",
    });
    try {
      await until(() => document.querySelector(".gift-unwrap-button"));
      const sealedRegion = document.querySelector(".gift-preview-region")?.textContent || "";
      assert.match(sealedRegion, /美国/);
      assert.match(sealedRegion, /US/);

      document.querySelector(".gift-unwrap-button").click();
      await until(() => document.querySelector(".gift-opened-card"));

      const regionBadge = document.querySelector(".gift-region-badge")?.textContent || "";
      assert.match(regionBadge, /美国/);
      assert.match(regionBadge, /US/);

      const regionSection = document.querySelector(".gift-region-section")?.textContent || "";
      assert.match(regionSection, /美国/);
      assert.match(regionSection, /US/);
      assert.match(regionSection, /建议使用美国节点稳定使用/);
    } finally {
      dom.window.close();
    }
  }

  {
    const { dom, document, until } = await mountGiftCard(bundleCode, {
      email: "bob@example.invalid",
      password: "Password123!",
      totpSecret: "",
      hasMailbox: false,
      mailMode: null,
      externalMailUrl: null,
      promoLabel: "Plus 正价账号",
      proxyCountry: "JP",
    });
    try {
      await until(() => document.querySelector(".gift-unwrap-button"));
      document.querySelector(".gift-unwrap-button").click();
      await until(() => document.querySelector(".gift-opened-card"));

      const regionSection = document.querySelector(".gift-region-section")?.textContent || "";
      assert.match(regionSection, /日本/);
      assert.match(regionSection, /JP/);
      assert.match(regionSection, /建议使用日本节点稳定使用/);
    } finally {
      dom.window.close();
    }
  }

  {
    const { dom, document, until } = await mountGiftCard(bundleCode, {
      email: "noregion@example.invalid",
      password: "Password123!",
      totpSecret: "",
      hasMailbox: false,
      mailMode: null,
      externalMailUrl: null,
      promoLabel: "Plus 正价账号",
      proxyCountry: null,
    });
    try {
      await until(() => document.querySelector(".gift-unwrap-button"));
      assert.equal(document.querySelector(".gift-preview-region"), null);
      document.querySelector(".gift-unwrap-button").click();
      await until(() => document.querySelector(".gift-opened-card"));
      assert.equal(document.querySelector(".gift-region-badge"), null);
      assert.equal(document.querySelector(".gift-region-section"), null);
    } finally {
      dom.window.close();
    }
  }

  console.log("PASS: compiled gift card UI displays proxy region (name + ISO code) and stable usage advice");
}
