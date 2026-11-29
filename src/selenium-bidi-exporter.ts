/**
 * SeleniumBiDiExporter: turn generated test cases into runnable Selenium
 * WebDriver BiDi test suites in Java, Python, TypeScript, Ruby or C#.
 *
 * Every suite starts the browser with BiDi enabled and listens for uncaught
 * JavaScript errors over the BiDi log module. Each test loads its page,
 * waits for the element, acts on it, and then fails if the page threw.
 * That is the check the generated test cases already promise ("no
 * JavaScript errors"), and it is one classic WebDriver cannot make.
 *
 * Export is plain templating over data the crawl already produced: no model
 * runs and no tokens are spent generating the code.
 */
import { GeneratedTestCase } from "./types.js";

export const EXPORT_LANGUAGES = ["java", "python", "typescript", "ruby", "csharp"] as const;
export type ExportLanguage = (typeof EXPORT_LANGUAGES)[number];

/** A test case plus the page it runs against. */
export interface ExportableTest {
  testCase: GeneratedTestCase;
  url: string;
}

/** The value typed into inputs, and expected back from them. */
export const EXPORT_INPUT_VALUE = "test-value";

/** Seconds each test waits for its element to appear. */
const ELEMENT_WAIT_SECONDS = 10;

/**
 * Milliseconds each test waits before checking for JavaScript errors. Errors
 * reach the listener asynchronously over BiDi, and a page often throws just
 * after the action returns (a timer, a fetch callback), so checking at once
 * would miss them.
 */
export const ERROR_SETTLE_MS = 500;

/** What a test does to its element once found. */
type Interaction = "type" | "hover" | "click";

/** One test, reduced to what every language template needs. */
interface TestPlan {
  /** Identifier-safe base name, unique within the suite. */
  key: string;
  /** Human-readable title. */
  title: string;
  url: string;
  locator: string;
  isXPath: boolean;
  interaction: Interaction;
}

const FILE_NAMES: Record<ExportLanguage, string> = {
  java: "ExportedBiDiTests.java",
  python: "test_exported_bidi.py",
  typescript: "exported-bidi.test.ts",
  ruby: "exported_bidi_spec.rb",
  csharp: "ExportedBiDiTests.cs",
};

export class SeleniumBiDiExporter {
  /** The conventional file name for a suite in this language. */
  static fileName(language: ExportLanguage): string {
    return FILE_NAMES[language];
  }

  static export(tests: ExportableTest[], language: ExportLanguage): string {
    const plans = this.plan(tests);
    switch (language) {
      case "java":
        return this.java(plans);
      case "python":
        return this.python(plans);
      case "typescript":
        return this.typescript(plans);
      case "ruby":
        return this.ruby(plans);
      case "csharp":
        return this.csharp(plans);
    }
  }

  // -------------------------------------------------------------------------
  // Planning
  // -------------------------------------------------------------------------

  private static plan(tests: ExportableTest[]): TestPlan[] {
    const used = new Set<string>();
    return tests.map(({ testCase, url }) => {
      const base = identifierWords(testCase.id || testCase.name).join("_") || "GENERATED_TEST";
      let key = base;
      for (let n = 2; used.has(key.toLowerCase()); n++) key = `${base}_${n}`;
      used.add(key.toLowerCase());

      return {
        key,
        title: testCase.id ? `${testCase.id}: ${testCase.name}` : testCase.name,
        url,
        locator: testCase.locator,
        isXPath: isXPath(testCase.locator),
        interaction: interactionFor(testCase),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Java (JUnit 5)
  // -------------------------------------------------------------------------

  private static java(plans: TestPlan[]): string {
    const tests = plans.map((p) => {
      const by = `${p.isXPath ? "By.xpath" : "By.cssSelector"}(${str(p.locator)})`;
      const act = {
        type: [
          "element.clear();",
          `element.sendKeys(${str(EXPORT_INPUT_VALUE)});`,
          `assertEquals(${str(EXPORT_INPUT_VALUE)}, element.getDomProperty("value"));`,
        ],
        hover: ["new Actions(driver).moveToElement(element).perform();"],
        click: ["element.click();"],
      }[p.interaction];
      return [
        "@Test",
        `@DisplayName(${str(p.title)})`,
        `void ${javaMethodName(p.key)}() {`,
        `    driver.get(${str(p.url)});`,
        `    WebElement element = find(${by});`,
        ...act.map((line) => `    ${line}`),
        "    assertNoJavaScriptErrors();",
        "}",
      ].join("\n");
    });

    return `${header("//")}
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.openqa.selenium.By;
import org.openqa.selenium.WebDriver;
import org.openqa.selenium.WebElement;
import org.openqa.selenium.bidi.module.LogInspector;
import org.openqa.selenium.chrome.ChromeDriver;
import org.openqa.selenium.chrome.ChromeOptions;
import org.openqa.selenium.interactions.Actions;
import org.openqa.selenium.support.ui.ExpectedConditions;
import org.openqa.selenium.support.ui.WebDriverWait;

class ExportedBiDiTests {
    private static WebDriver driver;
    private static LogInspector logInspector;
    private static final List<String> javaScriptErrors = new CopyOnWriteArrayList<>();

    @BeforeAll
    static void startBrowser() {
        ChromeOptions options = new ChromeOptions();
        options.enableBiDi();
        driver = new ChromeDriver(options);
        logInspector = new LogInspector(driver);
        logInspector.onJavaScriptException(entry -> javaScriptErrors.add(entry.getText()));
    }

    @AfterAll
    static void stopBrowser() {
        if (logInspector != null) logInspector.close();
        if (driver != null) driver.quit();
    }

    @BeforeEach
    void clearJavaScriptErrors() {
        javaScriptErrors.clear();
    }

    private static WebElement find(By locator) {
        return new WebDriverWait(driver, Duration.ofSeconds(${ELEMENT_WAIT_SECONDS}))
            .until(ExpectedConditions.presenceOfElementLocated(locator));
    }

    private static void assertNoJavaScriptErrors() {
        // JavaScript errors arrive over BiDi asynchronously; let late ones land.
        try {
            Thread.sleep(${ERROR_SETTLE_MS});
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        assertTrue(javaScriptErrors.isEmpty(), () -> "JavaScript errors: " + javaScriptErrors);
    }

${indent(tests.join("\n\n"), 4)}
}
`;
  }

  // -------------------------------------------------------------------------
  // Python (pytest)
  // -------------------------------------------------------------------------

  private static python(plans: TestPlan[]): string {
    const tests = plans.map((p) => {
      const by = p.isXPath ? "By.XPATH" : "By.CSS_SELECTOR";
      const act = {
        type: [
          "element.clear()",
          `element.send_keys(${str(EXPORT_INPUT_VALUE)})`,
          `assert element.get_property("value") == ${str(EXPORT_INPUT_VALUE)}`,
        ],
        hover: ["ActionChains(driver).move_to_element(element).perform()"],
        click: ["element.click()"],
      }[p.interaction];
      return [
        `def test_${p.key.toLowerCase()}(driver, javascript_errors):`,
        `    ${str(p.title)}`,
        `    driver.get(${str(p.url)})`,
        `    element = find(driver, ${by}, ${str(p.locator)})`,
        ...act.map((line) => `    ${line}`),
        '    assert_no_javascript_errors(javascript_errors)',
      ].join("\n");
    });

    return `${header("#")}
import time

import pytest
from selenium import webdriver
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait


@pytest.fixture(scope="module")
def driver():
    options = webdriver.ChromeOptions()
    options.enable_bidi = True
    driver = webdriver.Chrome(options=options)
    yield driver
    driver.quit()


@pytest.fixture
def javascript_errors(driver):
    errors = []
    handler_id = driver.script.add_javascript_error_handler(lambda entry: errors.append(entry.text))
    yield errors
    driver.script.remove_javascript_error_handler(handler_id)


def find(driver, by, value):
    return WebDriverWait(driver, ${ELEMENT_WAIT_SECONDS}).until(EC.presence_of_element_located((by, value)))


def assert_no_javascript_errors(errors):
    # JavaScript errors arrive over BiDi asynchronously; let late ones land.
    time.sleep(${ERROR_SETTLE_MS / 1000})
    assert errors == [], f"JavaScript errors: {errors}"


${tests.join("\n\n\n")}
`;
  }

  // -------------------------------------------------------------------------
  // TypeScript (mocha)
  // -------------------------------------------------------------------------

  private static typescript(plans: TestPlan[]): string {
    const tests = plans.map((p) => {
      const by = `${p.isXPath ? "By.xpath" : "By.css"}(${str(p.locator)})`;
      const act = {
        type: [
          "await element.clear();",
          `await element.sendKeys(${str(EXPORT_INPUT_VALUE)});`,
          // getAttribute, not getProperty: @types/selenium-webdriver only
          // declares the former, and for "value" it returns the live value.
          `assert.equal(await element.getAttribute("value"), ${str(EXPORT_INPUT_VALUE)});`,
        ],
        hover: ["await driver.actions().move({ origin: element }).perform();"],
        click: ["await element.click();"],
      }[p.interaction];
      return [
        `it(${str(p.title)}, async function () {`,
        `  await driver.get(${str(p.url)});`,
        `  const element = await find(${by});`,
        ...act.map((line) => `  ${line}`),
        '  await assertNoJavaScriptErrors();',
        "});",
      ].join("\n");
    });

    return `${header("//")}
import assert from "node:assert/strict";
import { Builder, By, until, WebDriver, WebElement } from "selenium-webdriver";
import { Options } from "selenium-webdriver/chrome.js";
import getLogInspector from "selenium-webdriver/bidi/logInspector.js";

describe("Exported BiDi tests", function () {
  this.timeout(60_000);

  let driver: WebDriver;
  let logInspector: Awaited<ReturnType<typeof getLogInspector>>;
  const javaScriptErrors: string[] = [];

  before(async function () {
    const options = new Options();
    options.enableBidi();
    driver = await new Builder().forBrowser("chrome").setChromeOptions(options).build();
    logInspector = await getLogInspector(driver);
    await logInspector.onJavascriptException((entry) => javaScriptErrors.push(entry.text));
  });

  after(async function () {
    await logInspector?.close();
    await driver?.quit();
  });

  beforeEach(function () {
    javaScriptErrors.length = 0;
  });

  function find(locator: By): Promise<WebElement> {
    return driver.wait(until.elementLocated(locator), ${ELEMENT_WAIT_SECONDS * 1000});
  }

  async function assertNoJavaScriptErrors(): Promise<void> {
    // JavaScript errors arrive over BiDi asynchronously; let late ones land.
    await driver.sleep(${ERROR_SETTLE_MS});
    assert.deepEqual(javaScriptErrors, [], "JavaScript errors were thrown");
  }

${indent(tests.join("\n\n"), 2)}
});
`;
  }

  // -------------------------------------------------------------------------
  // Ruby (RSpec)
  // -------------------------------------------------------------------------

  private static ruby(plans: TestPlan[]): string {
    const tests = plans.map((p) => {
      const by = `${p.isXPath ? "xpath" : "css"}: ${rubyStr(p.locator)}`;
      const act = {
        type: [
          "element.clear",
          `element.send_keys(${rubyStr(EXPORT_INPUT_VALUE)})`,
          `expect(element.property("value")).to eq(${rubyStr(EXPORT_INPUT_VALUE)})`,
        ],
        hover: ["@driver.action.move_to(element).perform"],
        click: ["element.click"],
      }[p.interaction];
      return [
        `it ${rubyStr(p.title)} do`,
        `  @driver.navigate.to(${rubyStr(p.url)})`,
        `  element = find(${by})`,
        ...act.map((line) => `  ${line}`),
        "  expect_no_javascript_errors",
        "end",
      ].join("\n");
    });

    return `${header("#")}
require "selenium-webdriver"

RSpec.describe "Exported BiDi tests" do
  before(:all) do
    options = Selenium::WebDriver::Options.chrome
    options.enable_bidi!
    @driver = Selenium::WebDriver.for(:chrome, options: options)
    @javascript_errors = []
    @driver.script.add_javascript_error_handler { |entry| @javascript_errors << entry.text }
  end

  after(:all) do
    @driver&.quit
  end

  before(:each) do
    @javascript_errors.clear
  end

  def find(**locator)
    Selenium::WebDriver::Wait.new(timeout: ${ELEMENT_WAIT_SECONDS}).until { @driver.find_element(**locator) }
  end

  def expect_no_javascript_errors
    # JavaScript errors arrive over BiDi asynchronously; let late ones land.
    sleep ${ERROR_SETTLE_MS / 1000}
    expect(@javascript_errors).to be_empty, "JavaScript errors: #{@javascript_errors}"
  end

${indent(tests.join("\n\n"), 2)}
end
`;
  }

  // -------------------------------------------------------------------------
  // C# (NUnit)
  // -------------------------------------------------------------------------

  private static csharp(plans: TestPlan[]): string {
    const tests = plans.map((p) => {
      const by = `${p.isXPath ? "By.XPath" : "By.CssSelector"}(${str(p.locator)})`;
      const act = {
        type: [
          "element.Clear();",
          `element.SendKeys(${str(EXPORT_INPUT_VALUE)});`,
          `Assert.That(element.GetDomProperty("value"), Is.EqualTo(${str(EXPORT_INPUT_VALUE)}));`,
        ],
        hover: ["new Actions(driver).MoveToElement(element).Perform();"],
        click: ["element.Click();"],
      }[p.interaction];
      return [
        `[Test(Description = ${str(p.title)})]`,
        `public void ${pascalCase(p.key)}()`,
        "{",
        `    driver.Navigate().GoToUrl(${str(p.url)});`,
        `    var element = Find(${by});`,
        ...act.map((line) => `    ${line}`),
        "    AssertNoJavaScriptErrors();",
        "}",
      ].join("\n");
    });

    return `${header("//")}
using System;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;
using NUnit.Framework;
using OpenQA.Selenium;
using OpenQA.Selenium.BiDi;
using OpenQA.Selenium.BiDi.Log;
using OpenQA.Selenium.Chrome;
using OpenQA.Selenium.Interactions;
using OpenQA.Selenium.Support.UI;

[TestFixture]
public class ExportedBiDiTests
{
    private IWebDriver driver = null!;
    private IBiDi? bidi;
    private readonly ConcurrentQueue<string> javaScriptErrors = new();

    [OneTimeSetUp]
    public async Task StartBrowser()
    {
        var options = new ChromeOptions { UseWebSocketUrl = true };
        driver = new ChromeDriver(options);
        bidi = await driver.AsBiDiAsync();
        await bidi.Log.EntryAdded.SubscribeAsync(entry =>
        {
            if (entry is JavascriptEntryAddedEventArgs) javaScriptErrors.Enqueue(entry.Text ?? "");
        });
    }

    [OneTimeTearDown]
    public async Task StopBrowser()
    {
        if (bidi is not null) await bidi.DisposeAsync();
        driver?.Quit();
    }

    [SetUp]
    public void ClearJavaScriptErrors() => javaScriptErrors.Clear();

    private IWebElement Find(By locator) =>
        new WebDriverWait(driver, TimeSpan.FromSeconds(${ELEMENT_WAIT_SECONDS})).Until(d => d.FindElement(locator));

    private void AssertNoJavaScriptErrors()
    {
        // JavaScript errors arrive over BiDi asynchronously; let late ones land.
        Thread.Sleep(${ERROR_SETTLE_MS});
        Assert.That(javaScriptErrors, Is.Empty, "JavaScript errors: " + string.Join("; ", javaScriptErrors));
    }

${indent(tests.join("\n\n"), 4)}
}
`;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function header(comment: string): string {
  return [
    `${comment} Generated by Cartographer: Selenium WebDriver BiDi tests.`,
    `${comment} Each test fails if the page throws an uncaught JavaScript error, caught over BiDi.`,
    `${comment} Inputs are filled with ${JSON.stringify(EXPORT_INPUT_VALUE)}; review destructive actions before running.`,
  ].join("\n");
}

/** XPath expressions start with a slash, a dot-slash or a parenthesis. */
function isXPath(locator: string): boolean {
  return /^\(*\.?\//.test(locator.trim());
}

function interactionFor(testCase: GeneratedTestCase): Interaction {
  if (testCase.actionType === "input") return "type";
  if (testCase.actionType === "hover") return "hover";
  return "click";
}

/** Upper-case alphanumeric words, for building identifiers. */
function identifierWords(text: string): string[] {
  return (text || "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => w.length > 0);
}

/** A double-quoted literal, valid in Java, Python, TypeScript and C#. */
function str(value: string): string {
  return JSON.stringify(value);
}

/** A double-quoted Ruby literal: JSON escaping plus "#" so "#{...}" never interpolates. */
function rubyStr(value: string): string {
  return JSON.stringify(value).replace(/#/g, "\\#");
}

function pascalCase(key: string): string {
  const name = key
    .split("_")
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join("");
  return /^[0-9]/.test(name) ? `Test${name}` : name;
}

function javaMethodName(key: string): string {
  const name = pascalCase(key);
  return /^Test/.test(name) ? `test${name.slice(4)}` : name.charAt(0).toLowerCase() + name.slice(1);
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? pad + line : line))
    .join("\n");
}
