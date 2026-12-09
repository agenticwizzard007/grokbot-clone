import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { botPageRoutes } from '../../../tests/bot-page-fixture.mjs';
const root=new URL('./',import.meta.url),output=new URL('compare/',root);fs.mkdirSync(output,{recursive:true});
const data=file=>`data:image/png;base64,${fs.readFileSync(new URL(file, file.startsWith('frames/') ? root : new URL('../../../.context/bpl/evidence/', root))).toString('base64')}`;
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
try{for(const [tab]of botPageRoutes.filter(([tab])=>!process.env.DESIGN_TABS||process.env.DESIGN_TABS.split(',').some(prefix=>tab.startsWith(prefix))))for(const width of tab==='artifacts'?[390,1024,1280]:[1024]){
 const images=[['Before',`before/${tab}-${width}.png`]];
 const frame=`frames/${tab}-${width}-light.png`;if(fs.existsSync(new URL(frame,root)))images.push(['Design',frame]);
 images.push(['After',`after/${tab}-${width}.png`]);
 const page=await browser.newPage({viewport:{width:width*images.length,height:(width<=760?844:900)+40}});
 await page.setContent(`<style>*{box-sizing:border-box}body{margin:0;display:flex;background:#eef0f2;font:600 14px/40px system-ui;color:#18202a}section{width:${width}px;flex:none}header{padding:0 16px;height:40px;border-right:1px solid #dcdee0}img{display:block;width:100%}</style>${images.map(([title,file])=>`<section><header>${title}</header><img src="${data(file)}"></section>`).join('')}`);
 await page.screenshot({path:new URL(`${tab}-${width}.png`,output).pathname});await page.close();execFileSync('pngquant',['--force','--speed','1','--quality','65-85','--ext','.png',new URL(`${tab}-${width}.png`,output).pathname]);
}}finally{await browser.close();}
