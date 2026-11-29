import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  SeleniumBiDiExporter,
  EXPORT_LANGUAGES,
  EXPORT_INPUT_VALUE,
} from "../../build/selenium-bidi-exporter.js";

function testCase(overrides = {}) {
  return {
    id: "TC_SHOP_BUTTON_1",
    name: 'Verify "Checkout" button is clickable',
    description: "",
    priority: "critical",
    actionType: "click",
    locator: "#checkout",
    preconditions: [],
    steps: [],
    expectedResults: [],
    intentScore: 90,
    tags: [],
    sourceElement: { path: "body > button", tag: "button", locator: "#checkout", intentReasons: [], intentScore: 90 },
    ...overrides,
  };
}

const URL = "https://shop.test/cart";
const exportOne = (language, overrides = {}, url = URL) =>
  SeleniumBiDiExporter.export([{ testCase: testCase(overrides), url }], language);

/** What turns BiDi on, and what listens for JavaScript errors, per binding. */
const BIDI_SETUP = {
  java: ["options.enableBiDi()", "new LogInspector(driver)", "onJavaScriptException("],
  python: ["options.enable_bidi = True", "driver.script.add_javascript_error_handler(", "remove_javascript_error_handler("],
  typescript: ["options.enableBidi()", "getLogInspector(driver)", "onJavascriptException("],
  ruby: ["options.enable_bidi!", "@driver.script.add_javascript_error_handler"],
  csharp: ["UseWebSocketUrl = true", "driver.AsBiDiAsync()", "bidi.Log.EntryAdded.SubscribeAsync(", "JavascriptEntryAddedEventArgs"],
};

/** The test-framework markers each suite must carry. */
const FRAMEWORK = {
  java: ["@Test", "@BeforeAll", "@AfterAll", "@BeforeEach", "void tcShopButton1()"],
  python: ["@pytest.fixture", "def test_tc_shop_button_1(driver, javascript_errors):"],
  typescript: ["describe(", "before(", "after(", "beforeEach(", 'it("TC_SHOP_BUTTON_1: '],
  ruby: ["RSpec.describe", "before(:all)", "after(:all)", "before(:each)", 'it "TC_SHOP_BUTTON_1: '],
  csharp: ["[TestFixture]", "[OneTimeSetUp]", "[OneTimeTearDown]", "[SetUp]", "public void TcShopButton1()"],
};

describe("SeleniumBiDiExporter", () => {
  for (const language of EXPORT_LANGUAGES) {
    describe(language, () => {
      const code = exportOne(language);

      it("enables BiDi and listens for JavaScript errors", () => {
        for (const token of BIDI_SETUP[language]) assert.ok(code.includes(token), `missing ${token}`);
      });

      it("is a test-framework suite", () => {
        for (const token of FRAMEWORK[language]) assert.ok(code.includes(token), `missing ${token}`);
      });

      it("navigates to the test's page and clicks the element", () => {
        assert.ok(code.includes(JSON.stringify(URL)));
        // Ruby escapes "#" so a locator can never start a #{...} interpolation.
        assert.ok(code.includes(language === "ruby" ? '"\\#checkout"' : '"#checkout"'));
        assert.match(code, /\.click\(?\)?|\.Click\(\)/i);
      });

      it("fails the test when the page threw", () => {
        assert.match(code, /JavaScript errors/);
      });

      it("types into inputs and checks the value", () => {
        const input = exportOne(language, { actionType: "input" });
        assert.ok(input.includes(JSON.stringify(EXPORT_INPUT_VALUE)));
        assert.match(input, /send_?keys/i);
        assert.match(input, /([Pp]roperty|getAttribute)\(?"value"/);
      });

      it("hovers for hover tests", () => {
        const hover = exportOne(language, { actionType: "hover" });
        assert.match(hover, /move_?to(_element)?|MoveToElement|moveToElement|move\(\{ origin/);
      });

      it("uses XPath for XPath locators", () => {
        const xpath = exportOne(language, { locator: "//button[@id='go']" });
        assert.match(xpath, /xpath|XPATH|XPath/);
        assert.doesNotMatch(xpath, /css|CSS_SELECTOR|CssSelector/i);
      });
    });
  }

  it("gives each test its own page URL", () => {
    const code = SeleniumBiDiExporter.export(
      [
        { testCase: testCase({ id: "TC_A_1" }), url: "https://shop.test/a" },
        { testCase: testCase({ id: "TC_B_1" }), url: "https://shop.test/b" },
      ],
      "python"
    );
    assert.match(code, /def test_tc_a_1[\s\S]*shop\.test\/a/);
    assert.match(code, /def test_tc_b_1[\s\S]*shop\.test\/b/);
  });

  it("keeps test names unique when IDs collide", () => {
    const code = SeleniumBiDiExporter.export(
      [
        { testCase: testCase(), url: URL },
        { testCase: testCase(), url: URL },
      ],
      "java"
    );
    assert.ok(code.includes("void tcShopButton1()"));
    assert.ok(code.includes("void tcShopButton12()"));
  });

  it("escapes locators and URLs so they cannot break out of a string", () => {
    const nasty = 'a[title="x"]\\ #{system("rm")}';
    for (const language of EXPORT_LANGUAGES) {
      const code = exportOne(language, { locator: nasty });
      assert.ok(!code.includes(`"${nasty}"`), `${language} left the locator unescaped`);
    }
    assert.ok(exportOne("ruby", { locator: nasty }).includes("\\#{system"), "Ruby must not interpolate #{...}");
  });

  it("falls back to the test name when there is no ID", () => {
    const code = exportOne("csharp", { id: "", name: "Click go" });
    assert.ok(code.includes("public void ClickGo()"));
    assert.ok(code.includes('Description = "Click go"'));
  });

  it("names a test even when the ID and name have no usable characters", () => {
    assert.ok(exportOne("python", { id: "", name: "!!!" }).includes("def test_generated_test("));
  });

  it("keeps identifiers valid when an ID starts with a digit", () => {
    assert.ok(exportOne("java", { id: "1_STEP" }).includes("void test1Step()"));
    assert.ok(exportOne("csharp", { id: "1_STEP" }).includes("public void Test1Step()"));
  });

  it("names a conventional file per language", () => {
    assert.equal(SeleniumBiDiExporter.fileName("java"), "ExportedBiDiTests.java");
    assert.equal(SeleniumBiDiExporter.fileName("python"), "test_exported_bidi.py");
    assert.equal(SeleniumBiDiExporter.fileName("typescript"), "exported-bidi.test.ts");
    assert.equal(SeleniumBiDiExporter.fileName("ruby"), "exported_bidi_spec.rb");
    assert.equal(SeleniumBiDiExporter.fileName("csharp"), "ExportedBiDiTests.cs");
  });
});
