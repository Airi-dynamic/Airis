import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
export const minimapBuildSource = `
import {measureLocalNativeGeometry} from './compiler/minimap/source/minimap-local-geometry.mjs';
import {minimapAuthorEnvironment} from './src/client/minimap/capture/minimap-environment';
import {minimapCssEnvironment} from './src/client/minimap/capture/minimap-css-environment';
import {minimapFlowRoots} from './src/client/minimap/capture/minimap-fragments';
import {applyVirtualBox} from './src/client/virtual/virtual-box';
import {readingFontSignature,readingFontEnvironment,readingLiveCss,readingStylesheetIdentity} from './src/client/reading/windows/reading-render-native';
import {PUBLIC_CONFIG} from './src/shared/public-config';
import {restoreReaderLayout} from './src/shared/reader/reader-layout-preferences';
import {applyDslAmbientPreference} from './src/client/dsl/dsl-motion';
// Capture the same initial presentation as a new reader, without browser
// storage. Explicit build-profile scales still own the three font controls.
const profileScales=['--font-scale','--code-font-scale','--dsl-font-scale'].map(name=>[name,document.documentElement.style.getPropertyValue(name)]);
restoreReaderLayout(PUBLIC_CONFIG.reader,()=>null);
applyDslAmbientPreference(true);
for(const [name,value]of profileScales)if(value)document.documentElement.style.setProperty(name,value);
const article=document.querySelector('.content'),roots=minimapFlowRoots(article),articleAttributes=[...article.attributes].map(attr=>[attr.name,attr.value]);
const lifetime=new AbortController();let descriptionConnected=false;
function description(){if(!descriptionConnected){window.minimapNativeDescription.connect(article,roots,lifetime.signal,articleAttributes);descriptionConnected=true;}return window.minimapNativeDescription;}
const boxes=[],headingBoxes=[],nestedBoxes=[],display=article.style.display,descriptions=new Map();
const descriptorEncoder=new TextEncoder();let pendingDescription,styleDependencies,boundaryDependencies,layoutDependencies;const pendingMeasured=new Map();
window.minimapBuild={
 async describeMany(from,maxRows,maxBytes){
  descriptions.clear();const rows=[];let bytes=0,i=from;
  for(;i<roots.length&&rows.length<maxRows;i++){
   const row=pendingDescription?.i===i?pendingDescription.value:{i,...await this.describe(i)};
   const size=pendingDescription?.i===i?pendingDescription.bytes:descriptorEncoder.encode(JSON.stringify(row)).length;
   if(rows.length&&bytes+size>maxBytes){pendingDescription={i,value:row,bytes:size};break;}
   pendingDescription=null;descriptions.set(i,row.resource);rows.push(row);bytes+=size;
   if(bytes>=maxBytes){i++;break;}
  }
  return {rows,next:i,bytes,residentRows:descriptions.size,pendingDescriptorBytes:pendingDescription?.bytes??0};
 },
 async measureMany(jobs,maxRows,maxBytes){
  // Input is already bounded by the host's row/byte transport limits. Keep
  // deferred results from this one wave when its measured output is larger
  // than the response budget, without mounting or measuring those roots twice.
  const active=jobs.slice(0,maxRows),measured=[];
  for(let at=0;at<active.length;){
   const job=active[at],cached=pendingMeasured.get(job.token);
   if(cached){
    // A retry can carry a descriptor whose result was already measured. Keep
    // its installation ordered with ordinary jobs, without measuring it again.
    if(job.resource)descriptions.set(job.i,job.resource);
    pendingMeasured.delete(job.token);measured.push(cached);at++;continue;
   }
   const resourceOf=job=>{
    if(job.resource)descriptions.set(job.i,job.resource);
    const resource=job.resource??descriptions.get(job.i);
    if(!resource)throw Error('Missing active native fragment descriptor '+job.i);
    return resource;
   };
   if(job.kind==='proof'){
    const value=window.minimapNativeProof.measure(resourceOf(job),job.profile,styleDependencies,boundaryDependencies,job.retainLayout===true);
    measured.push({token:job.token,value,bytes:descriptorEncoder.encode(JSON.stringify(value)).length});at++;
   }else{
    const group=[];
    while(at<active.length&&active[at].kind!=='proof'&&!pendingMeasured.has(active[at].token))group.push(active[at++]);
    const values=await window.minimapNativeLayout.renderMany(group.map(job=>({resource:resourceOf(job),profile:job.profile,proofTicket:job.proofTicket})),layoutDependencies);
    for(const [i,value]of values.entries())measured.push({token:group[i].token,value,bytes:descriptorEncoder.encode(JSON.stringify(value)).length});
   }
  }
  const values=[];let bytes=0,consumed=0;
  for(const row of measured){
   if(consumed&&(bytes>=maxBytes||bytes+row.bytes>maxBytes)){pendingMeasured.set(row.token,row);continue;}
   if(pendingMeasured.size){pendingMeasured.set(row.token,row);continue;}
   values.push(row.value);bytes+=row.bytes;consumed++;
  }
  return {values,consumed,bytes,pendingResultBytes:[...pendingMeasured.values()].reduce((sum,row)=>sum+row.bytes,0)};
 },
 releaseDescriptions(){descriptions.clear();pendingMeasured.clear();window.minimapNativeLayout.releaseProofTrees();},

 dependenciesPlan(styles,boundaries,layoutStyles=styles){styleDependencies=styles;boundaryDependencies=boundaries;layoutDependencies=layoutStyles;},
 setDependencyPlans(styles,boundaries,layoutStyles=styles){this.dependenciesPlan(styles,boundaries,layoutStyles);},
 count:roots.length,
 environment:()=>[minimapAuthorEnvironment(),[document.documentElement,document.body].map(node=>[...node.attributes].filter(attr=>attr.name!=='style'&&(attr.name!=='data-page-version'||readingLiveCss().includes('data-page-version'))).map(attr=>[attr.name,attr.value]))],
 begin(){article.style.display='none';},
 inputBatch(from,count){description();return description().inputBatch(from,count).map(row=>({...row,id:roots[row.i].id||roots[row.i].dataset.minimapFlowId}));},
 headingEvidence(ids){return description().headings(ids);},
 async describe(i){const row=await description().describe(i);descriptions.set(i,row.resource);return row;},
 // Every root reads immutable source and builds a detached clone. Keep the
 // bounded host wave in order while overlapping independent shard fetch and
 // decompression, rather than making each root wait for the previous fetch.
 async describeIndices(indices){return Promise.all(indices.map(async i=>({i,...await this.describe(i)})));},
 async describeBatch(from,targetBytes){
  const rows=[];let bytes=0,i=from;
  for(;i<roots.length;i++){
   const row=await this.describe(i);descriptions.set(i,row.resource);rows.push({i,...row});
   bytes+=row.resource.html.length*2;if(bytes>=targetBytes){i++;break;}
  }
  return {rows,next:i};
 },
 async measureBatch(jobs,styles,boundaries,layoutStyles=styles){
  const values=[];
  for(const job of jobs){
   const resource=job.resource??descriptions.get(job.i);if(!resource)throw Error('Missing native batch resource');
   if(job.kind==='proof')values.push(window.minimapNativeProof.measure(resource,job.profile,styles,boundaries));
   else values.push(await window.minimapNativeLayout.render(resource,job.profile,layoutStyles));
  }
  return values;
 },
 installBatch(rows){for(const row of rows)this.install(row.i,row.box,row.headings,row.shards);descriptions.clear();},
 profile:()=>({authorEnvironment:minimapAuthorEnvironment(),cssEnvironment:minimapCssEnvironment(readingLiveCss()),stylesheet:readingStylesheetIdentity(),dpr:devicePixelRatio||1,fontSignature:readingFontSignature(article),fontEnvironment:readingFontEnvironment(article),width:article.getBoundingClientRect().width,viewportWidth:innerWidth,viewportHeight:innerHeight,viewportCssWidth:visualViewport?.width??innerWidth,viewportCssHeight:visualViewport?.height??innerHeight,fontScale:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--font-scale'))||1,codeFontScale:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--code-font-scale'))||1,dslFontScale:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dsl-font-scale'))||1,theme:document.documentElement.dataset.theme}),
 dependencies(resource,profile,dependencies){return window.minimapNativeProof.measure(resource,profile,dependencies,dependencies).fonts;},
 render(resource,profile,dependencies){return window.minimapNativeLayout.render(resource,profile,dependencies);},
 install(i,box,headings,shards){boxes[i]=box;nestedBoxes.push(...(shards??[]));headingBoxes.push(...(headings??[]));},
 geometry(options){article.style.display=display;for(const [id,box]of nestedBoxes){const node=document.getElementById(id);if(node)applyVirtualBox(node,box);}for(const [id,height,inset=0]of headingBoxes){const node=document.getElementById(id);if(node)node.style.minHeight=Math.max(0,height-inset)+'px';}for(let i=0;i<roots.length;i++)if(roots[i].matches('[data-shard]')&&boxes[i])applyVirtualBox(roots[i],boxes[i]);return measureLocalNativeGeometry(article,roots,options);},
 dispose(){lifetime.abort();window.minimapNativeProof.dispose();window.minimapNativeLayout.dispose();window.minimapNativeDescription.dispose();}
};`;
export function buildMinimapRuntime() {
  return build({
    stdin: {
      contents: minimapBuildSource,
      resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
      loader: "ts",
    },
    define: {
      __AIRI_MINIMAP_BUILD__: "true",
      __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)),
    },
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
  }).then((r) => r.outputFiles[0].text);
}
