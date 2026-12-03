// node --import tsx tests/settings-reference-ui.mjs
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { APP_SECTIONS } from '../web/src/lib/navigation.ts';
import { inspectAlignment } from './layout-alignment-ui.mjs';
import { layoutServer } from './layout-fixture.mjs';

const output = path.resolve(process.env.SETTINGS_REFERENCE_EVIDENCE || '.context/settings-reference/matrix');
const widths = (process.env.SETTINGS_REFERENCE_WIDTHS || '320,390,500,768,1280').split(',').map(Number);
const sections = process.env.SETTINGS_REFERENCE_SECTIONS?.split(',') ?? ['', ...APP_SECTIONS, 'appearance/use', 'appearance/dashboards'];
const fixturesPath = process.env.SETTINGS_REFERENCE_SERVER;
const server = fixturesPath ? JSON.parse(await readFile(fixturesPath, 'utf8')) : await layoutServer({ customization: true });
const report = [];
let browser;

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 1, `${label}: expected ${expected}px, got ${actual}px`);
const settingsRegion = page => page.getByRole('region', { name: 'Settings', exact: true });
const settingsBack = page => settingsRegion(page).locator('.app-settings__nav').getByRole('button', { name: 'Back to chat', exact: true });
const phoneTabs = page => page.getByRole('navigation', { name: 'App navigation', exact: true });

async function checkFrame(page, width, theme, section) {
  const settings = settingsRegion(page);
  const phone = width <= 760;
  const isPhoneRoot = phone && !section;
  const shellHeader = page.locator('.shell-header');
  assert.equal(await page.locator('.sidebar, .phone-drawer, .shell-menu').count(), 0, 'Settings hides app navigation');
  assert.equal(await shellHeader.isVisible(), phone, 'The shared header is visible on phones');
  assert.equal(await phoneTabs(page).isVisible(), isPhoneRoot, 'Phone tabs appear on the Settings root');
  if (phone) {
    const back = shellHeader.getByRole('button', { name: 'Back', exact: true });
    assert.equal(await back.isVisible(), !isPhoneRoot, 'Phone sections have one shell Back');
    if (!isPhoneRoot) assert.ok((await back.boundingBox()).height >= 44, 'Phone Back has a 44px target');
    else assert.equal(await phoneTabs(page).getByRole('button', { name: 'Settings', exact: true }).getAttribute('aria-current'), 'page');
  } else {
    const back = settingsBack(page);
    assert.equal(await back.isVisible(), true, 'Desktop Back to chat is in the Settings column');
    const bounds = await back.boundingBox();
    assert.ok(bounds.height >= 44 && bounds.y + bounds.height <= page.viewportSize().height, 'Back to chat remains in the viewport');
  }
  if (!phone || isPhoneRoot) {
    assert.ok((await settings.locator('.settings-search').boundingBox()).height >= 44, 'Settings search keeps a 44px target');
    const navItems = await settings.locator('.settings-nav__item').evaluateAll(items => items.map(item => item.getBoundingClientRect().height));
    assert.ok(navItems.length > 0 && navItems.every(height => height >= 44), 'Settings section controls keep 44px targets');
  }

  const geometry = await settings.evaluate(frame => {
    const pane = frame.querySelector('.app-settings__main');
    const page = pane.querySelector(':scope > .layout-page');
    const content = page.querySelector(':scope > .layout-page__content');
    const title = content.querySelector(':scope > .layout-page__header > h1');
    const nav = frame.querySelector('.app-settings__nav');
    const bounds = frame.getBoundingClientRect();
    const pageStyles = getComputedStyle(page);
    return {
      left: bounds.left, top: bounds.top, right: bounds.right, viewport: innerWidth,
      titleSize: title ? parseFloat(getComputedStyle(title).fontSize) : null,
      navWidth: nav?.getBoundingClientRect().width ?? 0,
      paneWidth: pane.clientWidth,
      paneOverflow: pane.scrollWidth - pane.clientWidth,
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      contentWidth: content.getBoundingClientRect().width,
      contentOffset: content.getBoundingClientRect().left - pane.getBoundingClientRect().left,
      topGutter: parseFloat(pageStyles.paddingTop),
      leftGutter: parseFloat(pageStyles.paddingLeft), rightGutter: parseFloat(pageStyles.paddingRight),
      gutterToken: parseFloat(pageStyles.getPropertyValue('--layout-padding')),
      paneColor: getComputedStyle(pane).backgroundColor,
      navColor: nav ? getComputedStyle(nav).backgroundColor : null,
    };
  });
  const gutter = phone ? 16 : 32;
  near(geometry.left, 0, 'Settings starts at the left viewport edge');
  near(geometry.right, geometry.viewport, 'Settings reaches the right viewport edge');
  near(geometry.navWidth, phone ? 0 : 288, 'Desktop navigation width');
  near(geometry.gutterToken, gutter, 'Shared Page gutter token');
  near(geometry.leftGutter, gutter, 'Left Page gutter');
  near(geometry.rightGutter, gutter, 'Right Page gutter');
  near(geometry.contentWidth, Math.min(736, geometry.paneWidth - 2 * gutter), 'Settings content column width');
  near(geometry.contentOffset, (geometry.paneWidth - geometry.contentWidth) / 2, 'Settings column centers in its pane');
  assert.ok(geometry.paneOverflow <= 1 && geometry.documentOverflow <= 1, `Settings fits its pane and viewport: ${JSON.stringify(geometry)}`);
  if (!phone) {
    near(geometry.top, 0, 'Desktop Settings starts at the top viewport edge');
    near(geometry.topGutter, 40, 'Desktop title inset');
    assert.equal(geometry.titleSize, 28, 'Desktop page title is 28px');
    assert.notEqual(geometry.navColor, geometry.paneColor, 'The settings column has a distinct neutral surface');
  }
  const titles = { appearance: 'Layout', 'appearance/use': 'About you', 'appearance/dashboards': 'Dashboards' };
  if (section in titles) {
    const title = phone ? shellHeader.locator('.shell-header__title') : settings.locator('.layout-page__header > h1');
    assert.equal((await title.innerText()).trim(), titles[section], 'Phone and desktop use the same Layout section title');
  }
  for (const color of [geometry.paneColor, geometry.navColor].filter(Boolean)) {
    const channels = color.match(/\d+/g).slice(0, 3).map(Number);
    assert.ok(Math.max(...channels) - Math.min(...channels) <= 8, `${theme}: neutral Settings surface ${color}`);
    assert.equal(channels[0] < 128, theme === 'dark', `${theme}: light or dark Settings surface`);
  }
}

async function checkGroupedCard(page, phone) {
  const card = settingsRegion(page).locator('.settings-general .layout-card--list').first();
  const geometry = await card.evaluate(card => {
    const rect = el => el.getBoundingClientRect();
    const px = (el, property) => parseFloat(getComputedStyle(el)[property]);
    const bounds = rect(card);
    return {
      radius: px(card, 'borderTopLeftRadius'),
      contentLeft: bounds.left + px(card, 'borderLeftWidth'),
      contentRight: bounds.right - px(card, 'borderRightWidth'),
      rows: [...card.querySelectorAll(':scope > .layout-row')].map(row => {
        const bounds = rect(row);
        const trailing = row.querySelector('.layout-row__trailing');
        return {
          left: bounds.left, right: bounds.right, height: bounds.height,
          label: rect(row.querySelector('.layout-row__title')).left,
          labelText: row.querySelector('.layout-row__title').textContent,
          topPadding: px(row, 'paddingTop'), bottomPadding: px(row, 'paddingBottom'),
          divider: px(row, 'borderBottomWidth'),
          actionRight: rect(trailing).right,
          controlHeights: [...trailing.querySelectorAll('button')].map(button => rect(button).height),
        };
      }),
    };
  });
  const { rows } = geometry;
  assert.ok(rows.length > 1, 'General has a grouped card with multiple rows');
  near(geometry.radius, 16, 'Grouped card corner radius');
  for (const [index, row] of rows.entries()) {
    const label = row.labelText;
    near(row.left - geometry.contentLeft, 16, `${label} divider left inset`);
    near(geometry.contentRight - row.right, 16, `${label} divider right inset`);
    near(row.label, row.left, `${label} shares the label and divider left edge`);
    near(row.actionRight, row.right, `${label} action aligns with the divider right edge`);
    near(row.topPadding, 10, `${label} row top padding`);
    near(row.bottomPadding, 10, `${label} row bottom padding`);
    near(row.divider, index < rows.length - 1 ? 1 : 0, `${label} divider thickness`);
    assert.ok(row.height >= 64, `${label} row is at least 64px tall`);
    assert.ok(row.controlHeights.every(height => height >= 44), `${label} keeps 44px controls`);
  }
  const columnGap = await card.locator('xpath=ancestor::div[contains(@class,"layout-page__content")][1]').evaluate(el => parseFloat(getComputedStyle(el).rowGap));
  near(columnGap, phone ? 32 : 40, 'Settings section gap');
}

async function checkKeyboardFocus(page, control, label, wrapperSelector) {
  await page.keyboard.press('Tab');
  await control.evaluate(el => el.blur());
  const indicator = () => control.evaluate((el, selector) => {
    const style = getComputedStyle(selector ? el.closest(selector) : el);
    return {
      focused: el === document.activeElement && el.matches(':focus-visible'),
      outline: style.outlineStyle === 'none' ? '' : `${style.outlineWidth} ${style.outlineColor}`,
      shadow: style.boxShadow,
      border: style.borderColor,
    };
  }, wrapperSelector);
  const before = await indicator();
  await control.focus();
  const after = await indicator();
  assert.ok(after.focused, `${label} takes visible keyboard focus`);
  assert.ok(after.outline !== before.outline || after.shadow !== before.shadow || after.border !== before.border, `${label} displays a focus indicator`);
}

async function checkSelect(page) {
  const control = settingsRegion(page).getByRole('combobox', { name: 'Start on', exact: true });
  await control.waitFor();
  const assertChevron = async () => {
    const style = await control.evaluate(el => {
      const style = getComputedStyle(el);
      return { tag: el.tagName, appearance: style.appearance, image: style.backgroundImage, rightInset: parseFloat(style.paddingRight), height: el.getBoundingClientRect().height };
    });
    assert.equal(style.tag, 'SELECT', 'Layout uses a native select');
    assert.ok(style.height >= 44, 'Layout select has a 44px target');
    assert.ok(style.appearance !== 'none' || (style.image !== 'none' && style.rightInset >= 24), 'Layout select reserves space for a visible chevron');
  };
  await assertChevron();
  await checkKeyboardFocus(page, control, 'Layout select');
  await assertChevron();
}

async function checkSwitch(page, control) {
  const style = await control.evaluate(el => {
    const track = getComputedStyle(el, '::before');
    const button = el.getBoundingClientRect();
    return { track: [track.width, track.height], target: [button.width, button.height], background: getComputedStyle(el).backgroundColor };
  });
  assert.deepEqual(style.track, ['32px', '20px'], 'The switch track is 32px × 20px');
  assert.ok(style.target.every(size => size >= 44), 'The switch keeps its 44px target');
  assert.equal(style.background, 'rgba(0, 0, 0, 0)', 'The switch renders only one track');
  await checkKeyboardFocus(page, control, 'General switch');
}

async function checkLayoutGroups(page, dashboards) {
  const settings = settingsRegion(page);
  const controls = dashboards ? 'Dashboard controls' : 'Layout controls';
  await settings.getByRole('group', { name: controls, exact: true }).waitFor();
  const groups = await settings.locator('.appearance-settings .appearance-section > .layout-section__header > h2').allTextContents();
  // Phones: the shell header already says Dashboards, and Layout leaves dashboards to their own tab.
  const phone = page.viewportSize().width <= 760;
  if (dashboards) {
    assert.deepEqual(groups, phone ? ['Customize'] : ['Customize', 'Dashboards'], 'Dashboards shows only its own groups');
    assert.equal(await settings.locator('#appearance-dashboards[aria-label="Dashboards"]').count(), 1, 'The Dashboards list keeps its name');
  } else {
    for (const group of ['Customize', ...(phone ? [] : ['Dashboards']), 'Sidebar', 'Home', 'Shortcuts', 'Agent', 'Manage']) {
      assert.ok(groups.includes(group), `Layout includes the ${group} group`);
    }
    if (phone) assert.equal(await settings.locator('#appearance-dashboards').count(), 0, 'Phone Layout does not repeat Dashboards');
  }
}

async function checkDashboardScrollReset(page) {
  const settings = settingsRegion(page);
  const pane = settings.locator('.app-settings__main');
  const oldScroll = await pane.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  assert.ok(oldScroll > 0, 'The Layout section scrolls');
  await page.goto(`${server.base}/#settings/appearance/dashboards`);
  await checkLayoutGroups(page, true);
  await page.waitForFunction(() => document.querySelector('.app-settings__main').scrollTop <= 1).catch(async () => {
    const scroll = await pane.evaluate(el => el.scrollTop);
    assert.fail(`Dashboards should start at the top after Layout was scrolled, got ${scroll}px`);
  });
}

async function checkReturn(page, width) {
  const phone = width <= 760;
  const sidebar = page.locator('.sidebar');
  const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
  const settings = settingsRegion(page);
  await page.goto(`${server.base}/#bot/${server.fixture.bot.id}`);
  await page.locator('.composer__input').waitFor();
  if (phone) await menu.click();
  else {
    await sidebar.getByText('Research', { exact: true }).click();
    await page.locator('#shell-chat-header').getByRole('button', { name: 'Research', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  }
  const chatUrl = page.url();
  await sidebar.getByRole('button', { name: /Account & settings$/ }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).click();
  await settings.waitFor();
  assert.equal(await sidebar.count(), 0, 'Entering Settings removes the sidebar');
  if (phone) {
    await settings.getByRole('button', { name: 'General', exact: true }).click();
    await page.waitForURL('**/#settings/general');
    await page.locator('.shell-header').getByRole('button', { name: 'Back', exact: true }).click();
    await page.waitForURL('**/#settings');
    await phoneTabs(page).getByRole('button', { name: 'Bots', exact: true }).click();
    await page.waitForURL('**/#bots');
    assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'Leaving Settings restores the closed drawer trigger');
  } else {
    const assertRestoredChat = async () => {
      await page.waitForURL(chatUrl);
      await page.locator('#shell-chat-header').getByRole('button', { name: 'Research', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Expand sidebar', exact: true }).waitFor();
      near((await sidebar.boundingBox()).width, 76, 'Chat restores the collapsed sidebar');
    };
    await page.goBack();
    await assertRestoredChat();
    await page.goForward();
    await settingsBack(page).waitFor();
    assert.equal(await sidebar.count(), 0, 'Browser Forward restores full-screen Settings');
    await settingsBack(page).click();
    await assertRestoredChat();
  }
}

try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const width of widths) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.route('**/api/ui/config', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const config = await response.json();
      config.doc.theme.mode = theme;
      await route.fulfill({ response, json: config });
    });
    await context.addInitScript(({ theme, userId }) => {
      localStorage.setItem('swarm.theme', theme);
      localStorage.setItem(`swarm.ui.migrated:${userId}`, '1');
      localStorage.setItem('swarm.sidebarCollapsed', '0');
    }, { theme, userId: server.fixture.userId });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    for (const section of sections) {
      const hash = section ? `#settings/${section}` : '#settings';
      const screenshot = path.join(output, `${section.replaceAll('/', '-') || 'index'}-${width}-${theme}.png`);
      const issues = [];
      try {
        await page.goto(`${server.base}/${hash}`);
        await page.waitForFunction(hash => history.state?.swarmNavigation?.hash === hash, hash);
        const settings = settingsRegion(page);
        await settings.locator('.app-settings__main > .layout-page').waitFor();
        await settings.locator('.settings-page-loading').waitFor({ state: 'hidden' });
        await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        await page.evaluate(() => document.fonts.ready);
        await settings.locator('.app-settings__main').evaluate(el => { el.scrollTop = 0; });
        await page.screenshot({ path: screenshot, animations: 'disabled' });
        issues.push(...await page.evaluate(inspectAlignment, { selector: '.settings-reference' }));
        await checkFrame(page, width, theme, section);
        if (section === 'general') {
          await checkGroupedCard(page, width <= 760);
          if (width > 760) {
            await checkSwitch(page, settings.getByRole('switch', { name: 'Show details panel', exact: true }));
            await checkKeyboardFocus(page, settings.getByRole('button', { name: 'View', exact: true }), 'General action');
          } else {
            // Phones have no side details panel and no shortcut keyboard; Diagnostics stays.
            assert.equal(await settings.getByRole('switch', { name: 'Show details panel', exact: true }).count(), 0, 'Phones omit the details panel default');
            assert.equal(await settings.getByRole('heading', { name: 'Keyboard', exact: true }).count(), 0, 'Phones omit the Keyboard section');
            await checkKeyboardFocus(page, settings.getByRole('button', { name: 'Change', exact: true }), 'General action');
            assert.ok((await settings.getByRole('button', { name: 'Diagnostics', exact: true }).boundingBox()).height >= 44, 'Diagnostics keeps a 44px target');
          }
        }
        if (!section) {
          await checkKeyboardFocus(page, settings.getByRole('searchbox', { name: 'Search settings', exact: true }), 'Settings search', '.settings-search');
          if (width > 760) await checkKeyboardFocus(page, settingsBack(page), 'Back to chat');
        }
        if (section === 'appearance') {
          await checkLayoutGroups(page, false);
          await checkSelect(page);
          await checkDashboardScrollReset(page);
        }
        if (section === 'appearance/dashboards') await checkLayoutGroups(page, true);
      } catch (error) {
        issues.push(error.message);
        if (errors.length) await page.goto('about:blank');
      }
      issues.push(...errors.splice(0));
      report.push({ route: hash, width, theme, screenshot, issues });
      console.log(`${issues.length ? 'FAIL' : 'PASS'} ${hash} ${width} ${theme}${issues.length ? `: ${issues.join(' | ')}` : ''}`);
    }
    const issues = [];
    try { await checkReturn(page, width); } catch (error) { issues.push(error.message); }
    issues.push(...errors.splice(0));
    report.push({ route: 'Back restoration', width, theme, issues });
    console.log(`${issues.length ? 'FAIL' : 'PASS'} Back restoration ${width} ${theme}${issues.length ? `: ${issues.join(' | ')}` : ''}`);
    await context.close();
  }
} finally {
  await browser?.close();
  await server.close?.();
  await writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
}
const failed = report.filter(row => row.issues.length > 0).length;
console.log(`Settings reference: ${report.length - failed}/${report.length} checks passed`);
assert.equal(failed, 0, `${failed} Settings reference checks failed`);
