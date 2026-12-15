import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
export const minimapAtlasSource = String.raw`
import {copyMinimapEnvironment} from './src/client/minimap/capture/minimap-environment';
import {namespaceMirror} from './src/client/minimap/capture/minimap-dom-ids';
import {mirrorReadingCss} from './src/client/minimap/capture/minimap-css';
import {readingLiveCss} from './src/client/reading/windows/reading-render-native';
import {CODE_PROJECTION_CSS} from './src/client/code/code-projection.mjs';
import {bindMinimapElement} from './src/shared/minimap/minimap-placement.mjs';
import {reconcileMinimapAtlasChildren} from './src/client/minimap/capture/minimap-atlas-children.mjs';
import {bridgeMinimapSectionGuides} from './src/client/minimap/capture/minimap-section-guides';

import {sharedMinimapNativeStyles} from './src/client/minimap/capture/minimap-sidebar-native-surface';
let single,batchHost,batchShadow;const cameras=[];
let cssContext;
const escaped=text=>text.replace(/\\([\da-fA-F]{1,6})\s?|\\(.)/gu,(_,hex,char)=>hex?String.fromCodePoint(parseInt(hex,16)):char);
const policies=new WeakMap();
function withoutRelational(selector){
 let out='';
 for(let at=0;at<selector.length;){
  const match=/^:[\w-]+\(/u.exec(selector.slice(at));
  if(!match){out+=selector[at++];continue;}
  let end=at+match[0].length,depth=1,quote='';
  for(;end<selector.length&&depth;end++){const c=selector[end];if(c==='\\'){end++;continue;}if(quote){if(c===quote)quote='';continue;}if(c==='"'||c==="'")quote=c;else if(c==='(')depth++;else if(c===')')depth--;}
  const token=selector.slice(at,end);if(!/:has\(/iu.test(token))out+=token;at=end;
 }
 return out.trim()||'*';
}
function stylePolicy(sheet){
 let policy=policies.get(sheet);if(policy)return policy;
 policy={global:false,selectors:[]};policies.set(sheet,policy);
 try{
  const visit=rules=>{for(const rule of rules){
   if(rule.cssRules)visit(rule.cssRules);
   if(rule.type===CSSRule.IMPORT_RULE){policy.global=true;continue;}
   if(rule.initialValue&&/\bfixed\b|\battr\(/iu.test(escaped(rule.initialValue)))policy.global=true;
   if(!rule.selectorText)continue;
   const selector=escaped(rule.selectorText);
   if(/:host\b|::(?:part|slotted)\b/iu.test(selector)){policy.global=true;continue;}
   if(/:has\(/iu.test(selector)){
    const outer=withoutRelational(selector);
    if(document.documentElement.matches(outer)||document.body.matches(outer))policy.global=true;
   }
   const style=rule.style;
   // A variable cannot synthesize a new CSS identifier by concatenation. Keep
   // unknown fixed/attribute-valued author variables on the original camera;
   // ordinary color-valued background variables need no per-glyph style walk.
   if(style)for(const name of style)if(name.startsWith('--')&&/\bfixed\b|\battr\(/iu.test(escaped(style.getPropertyValue(name))))policy.global=true;
   const target=rule.selectorText.replace(/::[\w-]+(?:\([^)]*\))?/gu,'').split(',').map(value=>value.trim()||'*').join(',');
   if(style&&(/fixed|attr\(/iu.test(escaped(style.getPropertyValue('background')+' '+style.getPropertyValue('background-attachment')))||
    ['backdrop-filter','-webkit-backdrop-filter','mix-blend-mode'].some(name=>{const value=style.getPropertyValue(name);return value&&value!=='none'&&value!=='normal';})||
    /\banchor(?:-size)?\(/iu.test(style.cssText)))policy.selectors.push(target);
  }};visit(sheet.cssRules);
 }catch{policy.global=true;}
 return policy;
}
function context(){
 if(cssContext)return cssContext;
 const css=mirrorReadingCss(readingLiveCss(),'[data-minimap-root]')+' '+CODE_PROJECTION_CSS+' [data-minimap-sidebar] .reader-sidebar-body{display:block;overflow:visible;height:auto} [data-reading-render-sandbox],[data-reading-render-sandbox] *,[data-minimap-sidebar],[data-minimap-sidebar] *{content-visibility:visible!important;animation:none!important;transition:none!important}';
 return cssContext??={css};
}
function cameraEnvironment(profile){
 const root=document.createElement('html');root.dataset.minimapRoot='';
 copyMinimapEnvironment(document.documentElement,root,{position:'relative',width:'100%',height:'100%',overflow:'visible',...(profile.background?{background:'transparent'}:{})});
 const body=document.createElement('body');copyMinimapEnvironment(document.body,body,{margin:'0',width:'100%',height:'100%',overflow:'visible',...(profile.background?{background:'transparent'}:{})});
 return {root,body};
}
function createCamera(parent,share=false){
 let stage,plane,shadow,style,shared=false,activeRows=new Map(),pendingImages=[];
 return {
  prepare(rows,profile,mapWidth,from,divisor,pixelHeight){
   if(!stage){
    stage=document.createElement('div');stage.dataset.minimapAtlas='';stage.style.cssText='position:fixed;left:0;top:0;z-index:2147483647;background:var(--bg);pointer-events:none;overflow:hidden;contain:strict';
    shadow=stage.attachShadow({mode:'open'});style=document.createElement('style');style.textContent=context().css;
    const {root,body}=cameraEnvironment(profile);
    plane=document.createElement('div');plane.style.cssText='position:absolute;left:0;top:0;transform-origin:0 0';
    body.append(plane);root.append(body);shadow.append(style,root);parent.append(stage);
   }
   stage.style.background=profile.background??'var(--bg)';stage.style.width=mapWidth+'px';stage.style.height=pixelHeight/devicePixelRatio+'px';
   plane.style.width=profile.width+'px';plane.style.transform='scale('+mapWidth/profile.width+','+1/(divisor*devicePixelRatio)+') translateY('+(-from)+'px)';
   const next=new Map(),elements=[],incoming=[];
   let previous,previousEnd;
   for(const row of rows){let record=activeRows.get(row.key);
    if(!record){const template=document.createElement('template');template.innerHTML=row.markup;const element=template.content.firstElementChild;bindMinimapElement(element,row.placement);namespaceMirror(element);element.style.visibility='visible';element.style.setProperty('content-visibility','visible','important');incoming.push(element);record={element,origin:row.origin,localStyle:!!element.querySelector('style,link')};}
    const {element}=record,top=(row.top-record.origin)+'px';if(element.style.top!==top)element.style.top=top;next.set(row.key,record);elements.push(element);
    bridgeMinimapSectionGuides(element,previous,previous?row.top-previousEnd:0);
    previous=element;previousEnd=row.top+row.height;
   }
   if(share){const sheet=sharedMinimapNativeStyles(context(),[...next.values()].some(row=>row.localStyle)?'<style>':'');if(!!sheet!==shared){style.textContent=sheet?'/* shared native atlas CSS */':context().css;shadow.adoptedStyleSheets=sheet?[sheet]:[];shared=!!sheet;}}
   reconcileMinimapAtlasChildren(plane,elements);activeRows=next;
   pendingImages=incoming.flatMap(element=>[...element.querySelectorAll('img')]);
   return incoming.length;
  },
  async ready(){
   // Discover every newly attached face before reading a possibly already
   // fulfilled FontFaceSet.ready from the previous scene.
   plane.getBoundingClientRect();await document.fonts.ready;
   await Promise.all(pendingImages.map(image=>image.decode().catch(()=>{})));
  },
  place({x,y,cssFrom,cssTo}){stage.style.left=x+'px';stage.style.top=(y-cssFrom)+'px';stage.style.clipPath='inset('+cssFrom+'px 0 '+Math.max(0,parseFloat(stage.style.height)-cssTo)+'px 0)';},
  safe(){
   try{
    if(shadow.querySelector('link'))return false;
    for(const node of shadow.querySelectorAll('[style]')){
     const inline=node.style;
     for(const name of inline)if(name.startsWith('--')&&/\bfixed\b|\battr\(/iu.test(escaped(inline.getPropertyValue(name))))return false;
     if(/fixed|attr\(/iu.test(escaped(inline.backgroundAttachment+' '+inline.background))||
      ['backdrop-filter','-webkit-backdrop-filter','mix-blend-mode'].some(name=>{const value=inline.getPropertyValue(name);return value&&value!=='none'&&value!=='normal';})||/\banchor(?:-size)?\(/iu.test(inline.cssText))return false;
    }
    for(const sheet of [...shadow.styleSheets,...shadow.adoptedStyleSheets]){
     const base=shared?shadow.adoptedStyleSheets.includes(sheet):sheet===style.sheet,
      policy=base?(context().policy??=stylePolicy(sheet)):stylePolicy(sheet);
     if(policy.global)return false;
     for(const selector of policy.selectors)if(shadow.querySelector(selector))return false;
    }
    return true;
   }catch{return false;}
  },
  dispose(){stage?.remove();stage=plane=shadow=style=null;activeRows.clear();}
 };
}
function disposeBatch(){for(const camera of cameras)camera.dispose();cameras.length=0;batchHost?.remove();batchHost=batchShadow=null;}
function neutralBatchFrame(){
 // This extra host only packs independent cameras. An author effect applied
 // here would composite their pixels together (blur can cross camera edges),
 // whereas the original host applies that effect to each camera separately.
 const style=getComputedStyle(batchHost),none=name=>{const value=style.getPropertyValue(name);return !value||value==='none';};
 if(['filter','backdrop-filter','-webkit-backdrop-filter','transform','translate','rotate','scale','perspective','mask-image','-webkit-mask-image','mask-border-source','clip-path','box-shadow','background-image'].some(name=>!none(name)))return false;
 if(style.opacity!=='1'||style.mixBlendMode!=='normal'||style.clip!=='auto'||style.zoom!=='1')return false;
 // A containing block or decorated box would also change the cameras' packed
 // coordinates or add one decoration around the whole group instead of each.
 if(style.position!=='fixed'||style.display!=='block'||style.contain!=='none'||/\b(?:transform|perspective|filter|backdrop-filter|contain)\b/u.test(style.willChange))return false;
 if(parseFloat(style.left)!==0||parseFloat(style.top)!==0)return false;
 for(const side of ['top','right','bottom','left'])for(const kind of ['margin-','padding-','border-'])if(parseFloat(style.getPropertyValue(kind+side+(kind==='border-'?'-width':'')))!==0)return false;
 for(const corner of ['top-left','top-right','bottom-left','bottom-right'])if(style.getPropertyValue('border-'+corner+'-radius').split(/\s+/u).some(value=>parseFloat(value)!==0))return false;
 if(style.backgroundColor!=='rgba(0, 0, 0, 0)'||style.outlineStyle!=='none'&&parseFloat(style.outlineWidth)!==0)return false;
 for(const pseudo of ['::before','::after'])if(!['none','normal'].includes(getComputedStyle(batchHost,pseudo).content))return false;
 return true;
}
window.minimapNativeAtlas={
 paintContext(profile={}){
  // Read the exact camera inputs without mounting a scene or discovering fonts.
  const {root,body}=cameraEnvironment(profile),attributes=node=>[...node.attributes].map(({name,value})=>[name,value]);
  return {css:context().css,html:attributes(root),body:attributes(body)};
 },
 async render(...args){disposeBatch();single??=createCamera(document.body);single.prepare(...args);return single.ready();},
 async renderBatch(scenes,width,height){
  if(context().policy?.global)return false;
  single?.dispose();single=null;
  if(!batchHost){batchHost=document.createElement('div');batchHost.dataset.minimapAtlas='';batchHost.style.cssText='position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none';batchShadow=batchHost.attachShadow({mode:'open'});document.body.append(batchHost);}
  batchHost.style.width=width+'px';batchHost.style.height=height+'px';
  if(!neutralBatchFrame()){disposeBatch();return false;}
  while(cameras.length>scenes.length)cameras.pop().dispose();
  for(const [i,scene]of scenes.entries()){
   const camera=cameras[i]??(cameras[i]=createCamera(batchShadow,true));
   camera.prepare(scene.rows,scene.profile,scene.mapWidth,scene.from,scene.divisor,scene.pixelHeight);camera.place(scene);
  }
  // Every attach precedes the policy's computed-style reads and font join.
  for(const camera of cameras)if(!camera.safe()){disposeBatch();return false;}
  await Promise.all(cameras.map(camera=>camera.ready()));return true;
 },
 dispose(){single?.dispose();single=null;disposeBatch();}
};
`;
export function buildNativeAtlasRuntime() {
  return build({
    stdin: {
      contents: minimapAtlasSource,
      resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
      loader: "ts",
    },
    define: { __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)) },
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
  }).then((result) => result.outputFiles[0].text);
}
