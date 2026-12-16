import type { BrowserWindow } from 'electron'

/**
 * Real renderer / production preload / IPC / main-process SQLite gate.
 * Only the model endpoint is replaced by the bounded, loopback test server.
 */
export async function verifyMandatoryHumanGate(
  window: BrowserWindow,
  projectId: string
): Promise<unknown> {
  return window.webContents.executeJavaScript(`(async()=>{
    const projectId=${JSON.stringify(projectId)};
    const root='shape:gate-qa-root', expert='shape:gate-qa-expert', draftNode='shape:gate-qa-v1',
      seed='shape:gate-qa-seed', downstream='shape:gate-qa-consumer',
      processed='shape:gate-qa-transform', machine='shape:gate-qa-state';
    const draft='synthetic-provider-draft-V1', edited='synthetic-workbench-final-V2';
    const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
    const {ensureCanvasSaved}=await import('/src/canvas/flow-asset-actions.ts');
    const {createEdge}=await import('/src/canvas/graph.ts');
    const {runNodeManually}=await import('/src/engine/executor.ts');
    const {projectNodeOutputs}=await import('/src/nodes/nodeValues.ts');
    const value=(reply)=>{if(!reply.ok)throw new Error(reply.error.code);return reply.data};
    const must=(condition,code)=>{if(!condition)throw new Error('MANDATORY_GATE:'+code)};
    const key=(nodeId)=>({projectId,nodeId});
    const query=(nodeId)=>window.api.inspectFlowAgent(key(nodeId)).then(value);
    const view=()=>window.api.flowAgentCollaboration(key(expert)).then(value);
    const assets=(versionId)=>window.api.readFlowAsset({projectId,versionId}).then(value);
    const request=(nodeId,task,id)=>window.api.runFlowAgent({
      ...key(nodeId),action:'continue',requestId:id,eventId:id,expectedTaskId:task.taskId,
      expectedWaitRevision:task.waitRevision,traceId:'qa-human-gate',spanId:id,humanConfirmed:'gui'
    });
    const cooperate=(v,id,fields)=>window.api.cooperateFlowAgent({
      ...key(expert),taskId:v.task.taskId,waitRevision:v.task.waitRevision,revision:v.revision,
      eventId:id,action:'submit',text:'Fixture human decision',...fields
    });
    const poll=async(read,ready,label)=>{
      for(let i=0;i<250;i++){
        const state=await read();
        if(ready(state))return state;
        if(state&&['completed','failed','cancelled','blocked'].includes(state.state))
          throw new Error('MANDATORY_GATE:'+label+':'+state.state+':'+(state.code||'none'));
        await new Promise(r=>setTimeout(r,120));
      }
      throw new Error('MANDATORY_GATE:TIMEOUT:'+label);
    };
    const specialist=(target,mode)=>({
      schemaVersion:1,role:'specialist',interactionMode:mode,modelDefinitionId:'agent-test-model',
      skills:[],tools:[{id:'node.execute',version:'1'}],allowedNodeIds:[target],maxSteps:12,relations:[]
    });
    const graph={
      schemaVersion:1,graphId:'mandatory-human-gate',name:'Mandatory human gate',
      goal:'Adopt exact edited value before downstream',entry:expert,exits:[downstream],
      nodes:[
        {nodeId:expert,title:'Expert',participation:'collaborative',kind:'agent',goal:'Produce draft',completion:'Adopt revised draft',decisions:{allowed:['approve','edit','reject','respond']}},
        {nodeId:downstream,title:'Consumer',participation:'autonomous',kind:'agent',goal:'Transform exact adopted draft',completion:'Deliver result'}
      ],
      edges:[{from:{nodeId:expert,portId:'out-text'},to:{nodeId:downstream,portId:'in-text'},kind:'data'}]
    };
    const stateConfig={
      schemaVersion:1,initialState:'draft',states:['draft','working','waiting','completed'],
      transitions:[
        {from:'draft',event:'flow.started',to:'working'},
        ...['agent.dispatched','agent.completed','human.wait','flow.paused','flow.completed'].map(
          event=>({from:'working',event,to:event==='flow.completed'?'completed':['human.wait','flow.paused'].includes(event)?'waiting':'working'})
        ),{from:'waiting',event:'human.continue',to:'working'}
      ],relations:[]
    };
    const rootConfig={
      schemaVersion:1,role:'coordinator',interactionMode:'autonomous',modelDefinitionId:'agent-test-model',
      skills:[],tools:[{id:'agent.dispatch',version:'1'}],allowedNodeIds:[expert,downstream],maxSteps:24,
      executionMode:'graph',graph,relations:[{relationId:'gate-qa-state',kind:'observes',sourceNodeId:root,targetNodeId:machine}]
    };
    const nodes=[
      {id:seed,nodeType:'text',title:'Fixed fixture source',text:draft,x:50,y:80},
      {id:expert,nodeType:'agent',title:'Expert proposal',text:'Execute then propose completion.',config:JSON.stringify(specialist(draftNode,'collaborative')),x:450,y:80},
      {id:draftNode,nodeType:'processor',title:'Draft output',config:JSON.stringify({operation:'pass'}),x:450,y:650},
      {id:downstream,nodeType:'agent',title:'Consume adopted',text:'Use adopted output.',config:JSON.stringify(specialist(processed,'autonomous')),x:850,y:80},
      {id:processed,nodeType:'processor',title:'Downstream transform',config:JSON.stringify({operation:'template',template:'real-downstream:{{value}}'}),x:850,y:650},
      {id:root,nodeType:'agent',title:'Root',text:'Draft then downstream.',config:JSON.stringify(rootConfig),x:50,y:400},
      {id:machine,nodeType:'state-machine',title:'Flow state',config:JSON.stringify(stateConfig),x:50,y:700}
    ];
    nodes.forEach(({id,x,y,...props})=>editor.createShape({id,type:'node-card',x,y,props}));
    for(const [from,to,port] of [[seed,expert,'in-text'],[seed,draftNode,'in-value'],[expert,downstream,'in-text'],[expert,processed,'in-value']])
      must(createEdge(editor,{shapeId:from,portId:'out-text'},{shapeId:to,portId:port}),'CREATE_EDGE');
    await ensureCanvasSaved();
    const run=async(nodeId)=>{
      const state=await query(nodeId);
      if(state)editor.updateShape({id:nodeId,type:'node-card',meta:{...editor.getShape(nodeId).meta,agentTask:JSON.stringify(state)}});
      const reply=await runNodeManually(editor,projectId,[],nodeId);
      must(reply.status!=='failed','RENDERER_EXECUTOR_FAILED');
      await ensureCanvasSaved();
      return query(nodeId);
    };
    const button=document.querySelector('[data-node-id="'+root+'"] .node-standard-primary');
    must(button&&!button.disabled,'GUI_START');
    button.click();
    const waiting=await poll(()=>query(expert),x=>x?.state==='waiting'&&x.waitKind==='human','EXPERT_NOT_WAITING');
    const expectedRoot=await poll(()=>query(root),x=>x?.state==='waiting','ROOT_NOT_WAITING');
    const before=await view(), gate=before.task.humanGate;
    must(gate?.taskId===waiting.taskId&&gate.waitRevision===waiting.waitRevision&&gate.purpose==='adoption','BOUND_GATE');
    must(/^sha256:[a-f0-9]{64}$/.test(gate.gateId)&&gate.allowed.includes('edit'),'EDIT_ALLOWED');
    must(!editor.getShape(processed).meta.nodeRun,'NO_DOWNSTREAM_BEFORE_APPROVAL');
    must(!editor.getShape(expert).meta.nodeResult,'NO_FORMAL_EXPERT_OUTPUT_BEFORE_APPROVAL');
    const without=(await request(expert,waiting,'qa-no-decision'));
    must(!without.ok||without.data?.task?.state==='waiting','GENERIC_CONTINUE_DID_NOT_ADOPT');
    const stale=await request(expert,{...waiting,waitRevision:waiting.waitRevision+1},'qa-stale-continuation');
    must(!stale.ok,'STALE_WAIT_REJECTED');
    const v1=gate.proposalRefs[0];
    must(v1&&(await assets(v1.versionId)).value.text===draft,'V1_READ_BY_PUBLIC_IPC');
    const edit={decision:'edit',gateId:gate.gateId,selectedOutputs:[v1],editedOutput:{kind:'text',text:edited}};
    const wrong=await cooperate(await view(),'qa-wrong-gate',{...edit,gateId:'sha256:'+'0'.repeat(64)});
    must(!wrong.ok,'WRONG_GATE_REJECTED');
    const beforeEdit=await view();
    value(await cooperate(beforeEdit,'qa-exact-edit',edit));
    const submittedVersions=value(await window.api.listFlowAssets({projectId,nodeId:expert,portId:'out-text'}));
    must(submittedVersions?.length===1,'ONE_DIRECT_EDIT_VERSION');
    const adoptedV2=submittedVersions[0].ref;
    must((await assets(adoptedV2.versionId)).value.text===edited,'V2_DURABLY_SAVED_BEFORE_CONTINUE');
    value(await cooperate(beforeEdit,'qa-exact-edit',edit)); // Same decision ID is an idempotent replay.
    // The root owns the assigned expert. The real renderer rejects a direct
    // runNodeManually(expert); only the matching root can consume its submission.
    if((await query(root)).state!=='completed')await run(root);
    const done=await poll(()=>query(root),x=>x?.state==='completed','ROOT_NOT_COMPLETED');
    must((await query(expert))?.state==='completed','ROOT_CONSUMED_EXACT_EDIT');
    await ensureCanvasSaved();
    const downstreamRun=editor.getShape(processed).meta.nodeRun;
    must(downstreamRun?.status==='success','REAL_PROCESSOR_RAN');
    const bindings=(downstreamRun.fixedInputs??[]).flatMap(x=>x.assets);
    must(bindings.length===1&&bindings[0].versionId!==v1.versionId,'V2_VERSION_PASSED_DOWNSTREAM');
    const v2=bindings[0];
    must(v2.versionId===adoptedV2.versionId&&v2.assetId===adoptedV2.assetId,'SAME_V2_ID_THROUGH_DOWNSTREAM');
    must((await assets(v2.versionId)).value.text===edited,'READ_FIXED_V2');
    must((await assets(v1.versionId)).value.text===draft,'READ_IMMUTABLE_V1');
    must(projectNodeOutputs(editor.getShape(root))['out-text']?.text==='real-downstream:'+edited,'ROOT_FORMAL_OUTPUT_REFLECTS_EDIT');
    must(done.taskId===expectedRoot.taskId,'SAME_ROOT_GENERATION');
    return {status:'pass',boundary:'real renderer, preload, IPC, SQLite; deterministic local provider',
      checks:['gate blocks model finish','generic continue blocks','stale revision blocks','wrong gate blocks',
        'same decision replay safe','V1 remains readable','V2 fixed at real downstream','same root generation']};
  })()`)
}
