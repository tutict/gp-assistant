import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installHarnessState, openNewsResearchWorkspace, startBuiltAppServer, installAgentReplayState, mockResearchOverviewData, mockResearchMessagesData, mockResearchThreads, mockResearchThreadDetail } from "./ui-screenshot.mjs";

const require = createRequire(new URL("../desktop/frontend/package.json", import.meta.url));
const { chromium } = require("playwright");
const output = resolve(process.argv[2] || fileURLToPath(new URL("../artifacts/ui-upgrade/", import.meta.url)));
mkdirSync(output, { recursive: true });
const research = { overview: mockResearchOverviewData, messages: mockResearchMessagesData, threads: mockResearchThreads, detail: mockResearchThreadDetail };
const routes = [
  { name: "screen", hash: "sectionScreen", ready: ".screen-panel-container" },
  { name: "observe", hash: "sectionObserve", ready: ".observe-panel-container" },
  { name: "backtest", hash: "sectionBacktest", ready: ".backtest-run-button" },
  { name: "news", hash: "sectionNewsRag", ready: ".sentiment-panel" },
  { name: "agent", hash: "sectionAgent", ready: ".agent-workspace" },
];
const configurations = [];
for (const width of [390, 1440]) for (const theme of ["dark", "light"]) for (const density of ["comfortable", "compact"]) {
  configurations.push({width, height: width===390 ? 844 : 900, theme, density, fontScale:"standard"});
}
for (const width of [390,1440]) for (const fontScale of ["small","large"]) configurations.push({width,height:width===390?844:900,theme:"dark",density:"comfortable",fontScale});
for (const width of [360,430,768,769,980,1024,1180,1181,1280,1920,2560]) configurations.push({width,height:width<=768?844:900,theme:"dark",density:"comfortable",fontScale:"standard"});
configurations.push({width:844,height:390,theme:"dark",density:"comfortable",fontScale:"standard",motion:"reduce"});
// Exercise the real resize listener, without sending a prompt or changing device settings.
async function checkComposerInsets(page, height, inset) {
  const input = page.locator(".agent-input");
  const draft = "检查图表\n对照日期\n数据来源\n保留草稿";
  await input.fill("草稿");
  const initial = await input.boundingBox();
  await input.fill(draft);
  assert.ok((await input.boundingBox()).height > initial.height, "Composer must grow with a multiline draft");
  const setInset = (pixels) => page.evaluate((imeHeight) => {
    const root = document.documentElement;
    root.dataset.nativeKeyboard = imeHeight ? "open" : "closed";
    root.style.setProperty("--native-ime-height", imeHeight + "px");
    root.style.setProperty("--native-viewport-height", innerHeight + "px");
    window.dispatchEvent(new Event("gp-native-viewport-resize"));
  }, pixels);
  await setInset(inset);
  await page.locator('html[data-composer-keyboard="open"]').waitFor();
  for (const control of [input, page.locator(".agent-composer-card .send-btn")]) {
    const box = await control.boundingBox();
    assert.ok(box && box.height >= 47.5 && box.y >= 0 && box.y + box.height <= height - inset + 1,
      `Composer control clipped by simulated keyboard: ${JSON.stringify(box)}`);
  }
  await setInset(0);
  assert.equal(await input.inputValue(), draft);
}

async function checkWorkspaceInteractions(page, config, route) {
  const { width, height } = config;
  const button = name => page.getByRole("button", { name, exact: true });
  if (route === "screen" && width === 1440) {
    await button("收起主导航").click();
    assert.equal((await page.locator(".sidebar").boundingBox()).width, 64);
    await button("展开主导航").click();
    assert.equal((await page.locator(".sidebar").boundingBox()).width, 168);
  } else if (route === "observe") {
    const plot = page.locator(".kline-market-plot").first();
    await plot.press("ArrowLeft");
    await page.locator('[aria-label="选中K线"]').first().waitFor({ state: "attached" });
    await plot.press("Escape");
    await page.locator(".kline-fullscreen-toggle").first().click();
    await button("退出全屏").first().click();
    await page.locator(".kline-market-workspace.fullscreen").waitFor({ state: "detached" });
  } else if (route === "backtest") {
    const editor = page.locator(".backtest-parameter-groups");
    assert.equal(await editor.isVisible(), false);
    const plot = page.locator(".equity-chart-plot");
    await plot.press("Home");
    const tip = page.locator(".equity-chart-tooltip");
    const first = await tip.innerText();
    await plot.press("End");
    assert.notEqual(first, await tip.innerText());
    await plot.press("Escape");
    await tip.waitFor({ state: "hidden" });
    await button("调整参数").click();
    await editor.waitFor();
  } else if (route === "news" && width === 390) {
    const stream = page.locator(".research-stream-body");
    const message = page.locator(".research-event").nth(1);
    await message.waitFor();
    const top = await stream.evaluate(el => { el.scrollTop = 80; return el.scrollTop; });
    assert.ok(top > 0);
    await message.click();
    await page.waitForFunction(start => document.querySelector(".research-stream-body").scrollTop > start, top);
    await button("返回消息列表").scrollIntoViewIfNeeded();
    const pageTop = await page.evaluate(() => window.scrollY);
    await button("返回消息列表").click();
    await page.waitForFunction(start => document.querySelector(".research-stream-body").scrollTop === start, top);
    assert.equal(await page.evaluate(() => window.scrollY), pageTop, "Returning from message details must not add a page shift");
  } else if (route === "agent" && (width === 390 || width === 844)) {
    await checkComposerInsets(page, height, width === 390 ? 292 : 174);
  }
}

const report = { generatedAt: new Date().toISOString(), checks: [], failures: [] };
const {server,url}=await startBuiltAppServer();
const browser=await chromium.launch({headless:true});
try {
  for(const config of configurations) {
    const name=`${config.width}x${config.height}-${config.theme}-${config.density}-${config.fontScale}`;
    const context=await browser.newContext({viewport:{width:config.width,height:config.height},deviceScaleFactor:1,hasTouch:config.width<=768,colorScheme:config.theme,reducedMotion:config.motion || "no-preference"});
    const page=await context.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
    await installHarnessState(page,undefined,research);
    await installAgentReplayState(page);
    await page.route('**/api/screen',r=>r.fulfill({json:{total:12,returned:12,items:Array.from({length:12},(_,i)=>({stock:{code:`${600000+i}.SH`,name:i===11?'超长股票名称阅读与布局测试':'研究股票'+(i+1),industry:'制造业',price:i===10?null:20+i,change_pct:i%2?-.012:.018,pe:i===9?0:18,pb:2,eps:1.5},score:90-i,balanced_score:90-i,quality_score:80,trend_score:70,risk_score:20,reason_tags:['盈利稳定'],risk_tags:i===11?['估值偏高']:[],explanation:{basis:['盈利质量与趋势共同满足筛选条件。']}}))}}));
    const query=new URLSearchParams({theme:config.theme,density:config.density,fontScale:config.fontScale});
    for(const route of routes) {
      await page.goto(`${url}/?${query}#${route.hash}`,{waitUntil:'networkidle'});
      await page.locator(route.ready).first().waitFor();
      if(route.name==='screen') {await page.locator('.screen-panel-container .run-btn').click();await page.locator('.stock-row').first().waitFor();}
      if(route.name==='observe') {await page.locator('.observe-code-row input').fill('600519.SH');await page.locator('.observe-run-btn').click();await page.locator('.observe-result').waitFor();}
      if(route.name==='backtest') {await page.locator('.backtest-run-button').click();await page.locator('.backtest-result').waitFor();}
      const surfaces=[{name:route.name,openSources:false}];
      if(route.name==='news') surfaces.push({name:'news-sources',openSources:true});
      for(const surface of surfaces) {
      if(surface.openSources) await openNewsResearchWorkspace(page);
      const metrics=await page.evaluate(()=>{
        const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('[hidden], [inert]');};
        const ids=[...document.querySelectorAll('[id]')].map(e=>e.id);
        const hitAreas=[...document.querySelectorAll('button,select,summary,input:not([type=checkbox]):not([type=radio]),textarea,a.nav-link')].filter(visible).filter(e=>!e.closest('svg')).map(e=>({label:e.getAttribute('aria-label')||e.textContent?.trim().slice(0,40),width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height}));
        return {title:document.title,meaningful:document.querySelector('#root')?.textContent.length>30,overlay:!!document.querySelector('vite-error-overlay'),overflow:document.documentElement.scrollWidth>innerWidth+1,duplicateIds:ids.filter((id,i)=>ids.indexOf(id)!==i),shortTargets:innerWidth<=768?hitAreas.filter(r=>r.width<43.5||r.height<43.5):[],visibleRows:[...document.querySelectorAll('.stock-row')].filter(e=>{const r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight-(innerWidth<=768?60:0)}).length};
      });
      const check={configuration:name,route:surface.name,...metrics,errors:[...errors]};
      errors.length=0;
      report.checks.push(check);
      const rowTarget = route.name === 'screen' && config.fontScale === 'standard' && [390,1440].includes(config.width) ? config.width === 390 ? 2 : 8 : 0;
      if(metrics.overflow||metrics.overlay||!metrics.meaningful||metrics.duplicateIds.length||metrics.shortTargets.length||check.errors.length||metrics.visibleRows<rowTarget)report.failures.push(check);
      if([390,1440].includes(config.width)) {
        const directory=resolve(output,name);mkdirSync(directory,{recursive:true});
        await page.screenshot({path:resolve(directory,surface.name+'.png'),fullPage:false});
      }
      }
      if (config.theme === "dark" && config.density === "comfortable" && config.fontScale === "standard" &&
          [390, 844, 1024, 1440].includes(config.width)) {
        await checkWorkspaceInteractions(page, config, route.name);
        assert.deepEqual(errors, [], `${name}/${route.name} logged browser errors during interaction`);
      }
    }
    await context.close();
    console.log(`${name}: checked workspaces`);
  }
} finally {await browser.close();await new Promise(r=>server.close(r));}
writeFileSync(resolve(output,'report.json'),JSON.stringify(report,null,2));
console.log(`${report.checks.length} checks, ${report.failures.length} failures. Report: ${output}`);
if(report.failures.length)process.exitCode=1;
