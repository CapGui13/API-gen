(function(){
 'use strict';
 if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))throw Error('Local graphical prototype only');
 const ns='neon-beta-v1';
 ensureFreshIceConfig=async()=>({iceServers:[]});
 subscribeToSessionUpdates=()=>false;unsubscribeFromSessionUpdates=()=>{};
 if(typeof initPlayIncidents==='function')window.initPlayIncidents=()=>{};
 if(typeof reportPlayIncident==='function')window.reportPlayIncident=()=>{};
 initServiceWorker=()=>{};scheduleServiceWorkerInit=()=>{};
 prepareAutoCache=()=>{};scheduleAutoLandingPreload=()=>{};scheduleCreoleLobbyPreload=()=>{};
 fetchRandomDealsFromPool=async()=>null;startRandomDealPriorityPrecompute=()=>{};triggerRandomDealPoolReplenish=()=>{};
 scheduleRemoteLogFlush=()=>{};flushRemoteLogQueue=async()=>{};pushSessionLogEntries=async()=>{};pullSessionLog=async()=>[];
 uiChooseExportGitHub=()=>{};openPbnExportChoice=kind=>kind==='deal'?exportCurrentDealPbnLocal():exportSessionPbnLocal();
 uiTransferHost=()=>{};enableDeferredCodeOnlyRoomAccess=async()=>false;exchangePlayNavigationPresence=async()=>null;
 preferredRobotEngine=()=> 'pons';robotEngine='pons';robotBiddingMode='smart';robotShortNtMode=false;
 const origAssign=uiAssignSeat,origStage=uiStageSeatAssignment;
 uiAssignSeat=(seat,p)=>p===SEAT_PENDING?undefined:origAssign(seat,p);
 uiStageSeatAssignment=(seat,p)=>p===SEAT_PENDING?undefined:origStage(seat,p);
 const oldGrid=renderSeatAssignmentGrid,oldGrid2=renderSeatReorgModalGrid;
 function cleanGrid(){for(const q of document.querySelectorAll('[data-seat-select][data-participant-id]'))if(q.dataset.participantId===SEAT_PENDING)q.remove();}
 renderSeatAssignmentGrid=()=>{oldGrid();cleanGrid();};renderSeatReorgModalGrid=()=>{oldGrid2();cleanGrid();};
 const priorSet=uiSetRobotEngine;uiSetRobotEngine=e=>{if(e==='pons')priorSet(e);};
 const consume=shouldConsumeCloudUpdates;shouldConsumeCloudUpdates=()=>document.visibilityState==='visible'&&consume();
 const share=buildRoomShareUrl;buildRoomShareUrl=code=>{const url=share(code);url.pathname='/neon-graphical/emergency.html';url.searchParams.set('namespace',ns);return url;};
 window.addEventListener('DOMContentLoaded',()=>{
  const select=document.getElementById('robotEngineSelect');
  if(select){for(const opt of [...select.options])if(opt.value!=='pons')opt.remove();select.value='pons';}
  for(const a of document.querySelectorAll('.app-home-btn'))a.href='emergency.html?namespace='+ns;
  for(const b of document.querySelectorAll('[data-ui-click="report-bug"], [data-ui-click="report-entry-bug"], [data-ui-click="export-github"], [data-ui-click="transfer-host"]'))b.style.display='none';
 });
})();
