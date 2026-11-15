// Responsive landing, editor input, nested module loading and local launch-port regression.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
const root=resolve(import.meta.dirname,'../..'),shots=join(root,'bin/web/landing-shots');
const puppeteer=createRequire(join(root,'web/session/package.json'))('puppeteer-core');
await mkdir(shots,{recursive:true});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const children=[];
async function service(command,args,prefix){
 const child=spawn(command,args,{cwd:root,stdio:['ignore','pipe','pipe']});children.push(child);
 let buffered='',errors='';child.stderr.on('data',bytes=>{errors=(errors+bytes).slice(-4000);});
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Preview did not start: '+errors)),20000);
  child.once('exit',code=>{clearTimeout(timer);reject(Error('Preview exited: '+code+' '+errors));});
  child.stdout.on('data',bytes=>{buffered+=bytes;while(buffered.includes('\n')){const at=buffered.indexOf('\n'),line=buffered.slice(0,at).trim();buffered=buffered.slice(at+1);if(line.startsWith(prefix)){clearTimeout(timer);resolve(line.slice(prefix.length).trim());}}});
 });
}
const url=await service('python3',['scripts/serve-site.py','--port','0','--offline'],'RayDE landing page: ');
const browser=await puppeteer.launch({executablePath:process.env.CHROME??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-sandbox','--enable-unsafe-webgpu'],defaultViewport:{width:1440,height:1080}});
const temporary=await mkdtemp(join(tmpdir(),'rayde-nested-host-'));
const report={ok:false,mobile:[]},logs=[];
try{
 for(const width of [320,390,768]){
  const context=await browser.createBrowserContext(),page=await context.newPage(),requests=[];
  await page.setViewport({width,height:844,isMobile:true,deviceScaleFactor:1});
  page.on('request',request=>requests.push(new URL(request.url()).pathname));
  await page.goto(url,{waitUntil:'networkidle0'});
  assert.equal(await page.$eval('#editor',frame=>frame.hasAttribute('src')),false);
  assert.equal(requests.some(path=>/\.wasm$|\/(ashui-host|worker|thread|gpu-worker)/.test(path)),false,'Mobile loaded the runtime');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Mobile horizontal overflow');
  assert.equal(await page.$eval('.editor-poster',image=>image.complete&&image.naturalWidth>0),true);
  assert.equal(await page.$$eval('a[href^="#"]',links=>links.every(link=>document.querySelector(link.getAttribute('href')))),true);
  await page.screenshot({path:join(shots,`mobile-${width}.png`),fullPage:true});
  report.mobile.push(width);await context.close();
 }
 const page=await browser.newPage(),failures=[];
 await page.evaluateOnNewDocument(()=>Object.defineProperty(navigator,'hardwareConcurrency',{value:4}));
 await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'},{name:'prefers-reduced-motion',value:'reduce'}]);
 page.on('console',message=>logs.push(message.text()));page.on('pageerror',error=>failures.push(String(error)));
 // The static preview has no session backend; the page falls back to local editing when these calls are refused.
 const offlineApi=new Set(['/api/session','/api/demo/open']);
 page.on('response',response=>{if(response.status()>=400&&!response.url().endsWith('/favicon.ico')&&!offlineApi.has(new URL(response.url()).pathname))failures.push(response.status()+' '+new URL(response.url()).pathname);});
 const visit=new URL(url);visit.searchParams.append('env','RAYDE_PROBE=1');
 await page.goto(visit.href);
 await page.waitForFunction(()=>document.querySelector('#demo-state').hasAttribute('data-live'),{timeout:120000});
 const editor=await (await page.$('#editor')).contentFrame();
 assert.equal(await editor.$$eval('canvas',nodes=>nodes.length),1);
 assert.equal(await page.$$eval('canvas',nodes=>nodes.length),0);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.screenshot({path:join(shots,'desktop.png'),fullPage:true});
 await (await page.$('#editor')).screenshot({path:join(shots,'editor.png')});
 const probe=()=>editor.evaluate(()=>globalThis.__raydeProbe??null);
 const until=async(ready,what)=>{
  const deadline=Date.now()+30000;let seen=null;
  while(Date.now()<deadline){seen=await probe();if(seen&&ready(seen))return seen;await pause(500);}
  throw Error(what+'; last report: '+JSON.stringify(seen)?.slice(0,300));
 };
 const opened=await until(state=>state.tabs.length>0,'The editor did not report its state');
 assert.ok(opened.tabs.every(path=>path.startsWith('/workspace/project/')),'Tabs outside the demo workspace: '+opened.tabs);
 await pause(1000);
 await (await editor.$('#screen')).click({offset:{x:300,y:210}});
 const modifier=await editor.evaluate(()=>/mac/i.test(navigator.userAgentData?.platform??navigator.platform)?'Meta':'Control');
 await page.keyboard.down(modifier);await page.keyboard.press('a');await page.keyboard.up(modifier);
 await page.keyboard.type('class Main { static function main() { trace("Landing edit"); } }',{delay:5});
 await until(state=>state.active.endsWith('/src/Main.hx')&&state.dirty.some(path=>path.endsWith('/src/Main.hx')),'The edit did not reach the editor');
 report.editing=true;
 await page.setViewport({width:390,height:844,isMobile:true});
 await page.waitForFunction(()=>!document.querySelector('#editor').hasAttribute('src'));
 assert.equal(await page.$eval('#editor',frame=>frame.hidden),true);
 assert.equal(await page.$eval('.editor-poster',image=>!image.hidden),true);
 report.resizeStopsRuntime=true;
 await page.goto(new URL('/docs/',url),{waitUntil:'networkidle0'});
 assert.match(await page.title(),/Getting started/);report.docs=true;
 assert.deepEqual(failures,[]);
 await page.close();
 // The containing page and host deliberately live in different directories.
 await mkdir(join(temporary,'workspace'));
 await symlink(join(root,'site/dist'),join(temporary,'dist'),'dir');
 await writeFile(join(temporary,'index.html'),`<!doctype html><meta name="ashui-module" content="rayde.wasm"><style>body{margin:30px}#screen{width:1000px;height:650px}#status[hidden]{display:none}</style><div id="status"><h1 id="status-title"></h1><p id="status-detail"></p></div><canvas id="screen" tabindex="0" data-xwindow="fit"></canvas><pre id="out"></pre><script src="./dist/rayde-platform.js"></script><script type="module" src="./dist/ashui-host.mjs"></script>`);
 const nested=await service(join(root,'native/session/target/debug/rayde-session'),['--root',join(temporary,'workspace'),'--state-root',join(temporary,'state'),'--web',temporary,'--port','0'],'http://');
 const inline=await browser.newPage(),bad=[];
 await inline.evaluateOnNewDocument(()=>Object.defineProperty(navigator,'hardwareConcurrency',{value:4}));
 inline.on('response',response=>{if(response.status()>=400&&!response.url().endsWith('/favicon.ico')&&!offlineApi.has(new URL(response.url()).pathname))bad.push(response.status()+' '+new URL(response.url()).pathname);});
 inline.on('pageerror',error=>bad.push(String(error)));
 await inline.goto('http://'+nested+'?demo=1');
 await inline.waitForFunction(()=>document.querySelector('#status').hidden,{timeout:120000});
 assert.deepEqual(bad,[]);report.nestedModulePaths=true;
 await inline.screenshot({path:join(shots,'nested-host.png')});
 report.ok=true;console.log(JSON.stringify(report));
}catch(error){for(const page of await browser.pages()){if(page.url().startsWith('http'))await page.screenshot({path:join(shots,'failure.png'),fullPage:true}).catch(()=>{});}throw error;}finally{
 await writeFile(join(shots,'result.json'),JSON.stringify(report,null,2));await writeFile(join(shots,'browser.log'),logs.join('\n'));
 await browser.close();
 for(const child of children){if(child.exitCode===null){const ended=once(child,'exit');child.kill('SIGINT');await ended;}}
 await rm(temporary,{recursive:true,force:true});
}
