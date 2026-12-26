const $=id=>document.getElementById(id), mode=()=>document.querySelector('input[name=mode]:checked').value;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let release,images,api,port,transport,loader,busy=false,connected=false,finished=false,chosen='upgrade',classic=false,verified=false;
const log=t=>{$('log').textContent+=String(t);$('log').scrollTop=$('log').scrollHeight;}, line=t=>log(t+'\n');
const status=t=>{$('status').textContent=t;line(t);};
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
function step(n){for(let i=1;i<=4;i++){$('step'+i).className=i===n?'active':i<n?'past':'';if(i===n)$('step'+i).setAttribute('aria-current','step');else $('step'+i).removeAttribute('aria-current');}}
function controls(){const locked=busy||connected||!!port||finished;document.querySelectorAll('input[name=mode]').forEach(e=>e.disabled=locked);$('baud').disabled=locked;$('connect').disabled=!release||!api||locked;$('ack').disabled=busy||!connected;$('install').disabled=busy||!connected||!$('ack').checked;$('disconnect').disabled=busy;$('confirm').hidden=!connected||finished;$('recoveryActions').hidden=busy||!port||connected;$('recover').disabled=busy;$('again').disabled=!!port;}
function modeHint(){$('modeHint').textContent=mode()==='upgrade'?'Only the application partition will be written. Compatibility is checked before installation.':'All existing firmware, configuration and stored data will be erased. Back up anything you want to keep.';}
document.querySelectorAll('input[name=mode]').forEach(e=>e.onchange=modeHint);$('ack').onchange=controls;
function prepareConfirm(mac){$('device').textContent=mac;$('confirmTitle').textContent=chosen==='upgrade'?'Ready to update':'Ready for a clean installation';$('confirmText').textContent=chosen==='upgrade'?'Your saved configuration is not targeted by this update.':'This installation replaces the firmware and erases all previous data.';$('ackText').textContent=chosen==='upgrade'?'I have confirmed the device and understand that compatible settings should be retained.':'I confirm this is the intended miner and authorise erasing all its flash memory.';$('install').textContent=(chosen==='upgrade'?'Update to v':'Erase & install v')+release.version;$('ack').checked=false;connected=true;step(3);controls();}
function progress(p,text){$('progressBox').hidden=false;$('progress').value=p;$('percent').textContent=Math.round(p)+'%';$('progressText').textContent=text;}
// Separate flasher transport closure from normal-boot reset, matching the tested Terminal sequence.
async function resetNormalBoot(p){
 const pins=async(dtr,rts)=>{await p.setSignals({dataTerminalReady:dtr,requestToSend:rts,break:false});line('Reset signals: DTR='+Number(dtr)+' RTS='+Number(rts));};
 await pins(false,false);await sleep(500);await pins(false,true);await sleep(250);await pins(false,false);await sleep(100);
 line('Normal-boot reset pulse sent.');
 // Read startup text for a bounded period; always cancel and release the reader before closing.
 let reader,boot='',observed=false,timer;
 try {
  reader=p.readable.getReader();const decoder=new TextDecoder();const deadline=Date.now()+18000;
  while(Date.now()<deadline){
   const result=await Promise.race([reader.read(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(1,deadline-Date.now()));})]);clearTimeout(timer);
   if(!result||result.done)break;
   boot=(boot+decoder.decode(result.value,{stream:true})).slice(-4096);
   if(/Macximum Miner firmware v2\.2\.1(?:\r?\n|$)/.test(boot)){observed=true;break;}
  }
 }catch(e){line('Boot observation unavailable: '+e.message);}
 finally{clearTimeout(timer);if(reader){try{await reader.cancel();}catch(e){line('Reader cancel: '+e.message);}reader.releaseLock();}}
 line(observed?'v2.2.1 firmware boot banner observed.':'Firmware boot banner not observed; check LCD.');
 await pins(false,false);
 return observed;
}
async function releasePort(reset){let warnings=[],observed=false;const p=port;
 if(!p){connected=false;return {warnings,observed};}
 if(p.readable||p.writable){
  try{await p.setSignals({dataTerminalReady:false,requestToSend:false,break:false});}catch(e){warnings.push('Signals: '+e.message);}
  try{if(transport){await transport.disconnect();}else{await p.close();}}catch(e){warnings.push('Disconnect: '+e.message);}
 }
 if(p.readable||p.writable){try{await p.close();}catch(e){warnings.push('Port still open: '+e.message);}}
 if(reset&&!(p.readable||p.writable)){
  try{await sleep(250);await p.open({baudRate:115200,bufferSize:65536,flowControl:'none'});observed=await resetNormalBoot(p);}catch(e){warnings.push('Restart: '+e.message);}
  finally{if(p.readable||p.writable){try{await p.setSignals({dataTerminalReady:false,requestToSend:false,break:false});}catch(e){warnings.push('Signals: '+e.message);}try{await p.close();}catch(e){warnings.push('Close after restart: '+e.message);}}}
 }
 if(p.readable||p.writable){warnings.push('USB remains open. Use Release USB & restart or close this tab.');transport=null;}else{line('USB serial port closed.');port=null;transport=null;loader=null;classic=false;}
 connected=false;warnings.forEach(line);return {warnings,observed};
}
async function init(){controls();try{
 const r=await fetch('release.json',{cache:'no-store'});if(!r.ok)throw Error('Firmware release files not prepared');const m=await r.json();if(m.version!=='2.2.1'||m.edition!=='PUBLIC')throw Error('Unsupported release');
 const layout=[['bootloader.bin',4096,32768],['partitions.bin',32768,36864],['boot_app0.bin',57344,65536],['firmware.bin',65536,0x1f0000]];
 if(!Array.isArray(m.images)||m.images.length!==4)throw Error('Invalid image list');images=[];
 for(let i=0;i<4;i++){const p=m.images[i], [name,address,end]=layout[i];if(p.name!==name||p.address!==address||!Number.isInteger(p.size)||p.size<=0||p.size%4||p.address+p.size>end||!/^[a-f0-9]{32}$/.test(p.md5))throw Error('Invalid image layout');const f=await fetch('firmware/'+name,{cache:'no-store'});if(!f.ok)throw Error('Missing '+name);const data=new Uint8Array(await f.arrayBuffer());if(data.length!==p.size||hex(await crypto.subtle.digest('SHA-256',data))!==p.sha256)throw Error('Integrity failure: '+name);images.push({...p,data});line('Verified '+name);}
 if(!window.isSecureContext||!navigator.serial)throw Error('Use desktop Chrome or Edge');
 api=await import('https://unpkg.com/esptool-js@0.7.1/bundle.js');if(!api.Transport||!api.ESPLoader)throw Error('Invalid loader library');release=m;$('banner').innerHTML='<strong>Public v2.2.1 GM</strong><span>Verified firmware files. New installations require your own pool and wallet.</span>';$('releaseTag').textContent='FIRMWARE RELEASE';$('version').textContent='v'+m.version;$('releaseSub').textContent='Freenove 2.8-inch · verified files';status('Ready to connect at 115200 baud.');
 }catch(e){$('version').textContent='Unavailable';$('releaseSub').textContent='See status below';status('Installation unavailable: '+e.message+'. No device has been written.');}finally{controls();}}
$('connect').onclick=async()=>{if(!api||!release||busy||port)return;verified=false;classic=false;chosen=mode();$('progressBox').hidden=true;busy=true;step(2);controls();try{port=await navigator.serial.requestPort();transport=new api.Transport(port,true);loader=new api.ESPLoader({transport,baudrate:Number($('baud').value),terminal:{clean(){},writeLine:line,write:log},debugLogging:false});$('log').textContent='';status('Connecting automatically…');const chip=await loader.main();if(loader.chip.CHIP_NAME!=='ESP32'||loader.secureDownloadMode||!loader.IS_STUB)throw Error('Unsupported device or programming mode');classic=true;const id=await loader.readFlashId();if(((id>>>16)&255)!==0x16||![id&255,(id>>>8)&255].every(x=>x!==0&&x!==255))throw Error('Expected readable 4 MB flash; not verified');
const macs=[...$('log').textContent.matchAll(/MAC:\s*([0-9a-f:]{17})/gi)];const mac=macs.at(-1)?.[1];if(!mac)throw Error('Device MAC could not be verified');const device='MX-'+mac.replaceAll(':','').slice(-6).toUpperCase();
if(chosen==='upgrade'){
 status('Checking partition layout and active application slot…');
 if((await loader.flashMd5sum(0x8000,release.partition.size)).toLowerCase()!==release.partition.md5)throw Error('Unrecognised partition layout. Nothing written');
 if((await loader.flashMd5sum(0xe000,release.ota.size)).toLowerCase()!==release.ota.md5)throw Error('Active application slot not verified. Nothing written');
 if((await loader.flashMd5sum(0x1f0000,4096)).toLowerCase()!==release.app1EmptyMd5)throw Error('Second application slot is not blank. Nothing written');
 let match=null;for(const a of release.baselines){if((await loader.flashMd5sum(0x10000,a.size)).toLowerCase()===a.md5){match=a;break;}}
 if(!match)throw Error('Unrecognised application. Nothing written');
 if(match.size===images[3].size && match.md5===images[3].md5)throw Error('Public v'+release.version+' is already installed. Nothing written');
 line('Recognised installed firmware: '+match.version);prepareConfirm(device+' · '+mac+' · ESP32 · 4 MB · v'+match.version);
}else{prepareConfirm(device+' · '+mac+' · ESP32 · 4 MB');}
status('Device connected. Check the device and confirm.');}catch(e){status('Connection / compatibility check: '+e.message);await releasePort(classic);step(1);}finally{busy=false;controls();}};
function finish(){finished=true;connected=false;step(4);$('flow').hidden=true;$('result').hidden=false;$('resultTitle').textContent='Firmware written & verified';$('resultText').textContent='Macximum Miner v'+release.version+' was written and verified. Check the miner display to confirm it has restarted.';$('nextSteps').innerHTML=chosen==='upgrade'?'<strong>What to do next</strong><ol><li>Check the miner screen. If it stays blank, unplug and reconnect USB after verification.</li><li>Check the firmware version and saved Wi-Fi, wallet and display settings.</li><li>Confirm mining resumes.</li></ol>':'<strong>What to do next</strong><ol><li>Check the miner screen. If it stays blank, unplug and reconnect USB after verification.</li><li>Follow the Wi-Fi setup screen on your miner.</li><li>Enter your own wallet and pool details.</li></ol>';$('again').textContent='Install another miner';$('again').disabled=!!port;$('result').focus();$('result').scrollIntoView({block:'start'});}
$('install').onclick=async()=>{if(busy||!connected||!$('ack').checked)return;busy=true;controls();try{
 progress(0,'Preparing firmware');$('progressBox').scrollIntoView({block:'nearest'});const parts=chosen==='upgrade'?[images[3]]:images;const total=parts.reduce((s,p)=>s+p.size,0);status(chosen==='upgrade'?'Writing application only. Do not disconnect.':'Erasing and writing firmware. Do not disconnect.');const bySize=new Map(parts.map(p=>[p.size,p.md5]));if(bySize.size!==parts.length)throw Error('Duplicate image length; cannot verify');await loader.writeFlash({fileArray:parts.map(p=>({data:p.data,address:p.address})),flashMode:'keep',flashFreq:'keep',flashSize:'keep',eraseAll:chosen==='factory',compress:true,calculateMD5Hash(data){const expected=bySize.get(data.length);if(!expected)throw Error('Unexpected image length');return expected;},reportProgress(i,w,t){const before=parts.slice(0,i).reduce((s,p)=>s+p.size,0);progress(Math.min(99,100*(before+parts[i].size*(t?w/t:0))/total),'Writing '+parts[i].name);}});
 for(const p of parts){if((await loader.flashMd5sum(p.address,p.size)).toLowerCase()!==p.md5)throw Error('Read-back verification failed: '+p.name);line('Read-back MD5 verified: '+p.name);}verified=true;progress(100,'Firmware written and verified');status('Restarting and releasing USB…');const result=await releasePort(true);status(result.warnings.length?'Firmware verified. Restart or USB release needs attention; see diagnostics.':result.observed?'Firmware boot banner observed. USB released. Check display and mining.':'Firmware verified. USB released. Check display and mining.');finish();
 }catch(e){status('Installation failed: '+e.message+'. Firmware may need recovery. Copy diagnostics before retrying.');$('progressText').textContent='Installation stopped';connected=false;await releasePort(classic);step(1);}finally{busy=false;controls();}};
$('disconnect').onclick=async()=>{busy=true;controls();const result=await releasePort(true);connected=false;busy=false;$('device').textContent=port?'USB still open':'No miner connected';step(1);status(result.warnings.length?'Restart / release needs attention; see diagnostics.':'USB released; check that the miner has restarted.');controls();};$('recover').onclick=async()=>{busy=true;controls();const result=await releasePort(true);busy=false;status(result.warnings.length?'USB release needs attention.':'USB released; check miner display.');controls();};
$('again').onclick=()=>{if(port)return;finished=false;$('flow').hidden=false;$('result').hidden=true;$('progressBox').hidden=true;$('device').textContent='No miner connected';$('ack').checked=false;step(1);status(release?'Ready to connect another miner.':'Firmware unavailable. Check diagnostics.');controls();};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('log').textContent);$('copy').textContent='Copied';}catch(e){line('Copy failed: '+e.message);}};init();
