import { describe, expect, it } from 'vitest'
import {
  activeChatConversation,
  chatConversations,
  createChatConversation,
  editChatMessage,
  parseChat,
  updateChatDocuments,
  mergeChatReply,
  changeChatOutput,
  chatOutputText,
  prepareChatRegeneration,
  selectChatConversation,
  serializeChat,
  updateActiveChatConversation
} from '../src/shared/engine/chat-data'

const legacyText = JSON.stringify({
  modelKey: 'provider::model',
  messages: [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答', reasoning: '模型返回的思考' },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '第二答' }
  ]
})

describe('对话节点会话数据', () => {
  it('读取旧 messages 结构时不丢失当前会话或 reasoning', () => {
    const data = parseChat(legacyText)
    expect(data.conversations).toBeUndefined()
    expect(activeChatConversation(data).messages).toHaveLength(4)
    expect(activeChatConversation(data).messages[1]).toMatchObject({
      content: '第一答',
      reasoning: '模型返回的思考'
    })
  })

  it('新建和切换历史会话时，执行器视图始终镜像当前会话', () => {
    const old = parseChat(legacyText)
    const created = createChatConversation(old, 42)
    expect(chatConversations(created)).toHaveLength(2)
    expect(activeChatConversation(created).messages).toEqual([])
    const withDraft = updateActiveChatConversation(created, [{ role: 'user', content: '新会话问题' }], '', 43)
    const switched = selectChatConversation(withDraft, 'legacy-current')
    expect(switched.messages.map((message) => message.content)).toEqual([
      '第一问',
      '第一答',
      '第二问',
      '第二答'
    ])
    const restored = selectChatConversation(switched, 'chat-42')
    expect(restored.messages).toEqual([{ role: 'user', content: '新会话问题' }])
    expect(parseChat(serializeChat(restored)).messages).toEqual([{ role: 'user', content: '新会话问题' }])
  })

  it('修改任意消息会保留修改项并截断后续，同时清除过期摘要', () => {
    const edited = editChatMessage({ ...parseChat(legacyText), summary: '旧摘要' }, 1, '改写后的第一答', 99)
    expect(edited?.messages).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '改写后的第一答' }
    ])
    expect(edited?.summary).toBe('')
  })

  it('重新生成 assistant 时回到对应 user 消息，让 executor 只读取该分支', () => {
    const regenerated = prepareChatRegeneration(parseChat(legacyText), 3, 100)
    expect(regenerated?.messages).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答', reasoning: '模型返回的思考' },
      { role: 'user', content: '第二问' }
    ])
    expect(activeChatConversation(regenerated!).messages.at(-1)).toEqual({
      role: 'user',
      content: '第二问'
    })
  })
})

describe('会话边界与固定交付', () => {
  it('旧节点的全局文档只迁移给原活动会话，其他会话不继承；恢复后仍可分别移除', () => {
    const docA={name:'甲',content:'甲的材料'}
    const docB={name:'乙',content:'乙的材料'}
    const legacy={...createChatConversation(parseChat(legacyText),42),documents:[docA]}
    const {conversations}=legacy
    const raw=JSON.stringify({...legacy,conversations:conversations?.map((entry)=>({...entry,documents:undefined})),activeConversationId:'legacy-current'})
    const a=parseChat(raw)
    expect(a.documents).toEqual([docA])
    const b=selectChatConversation(a,'chat-42')
    expect(b.documents).toEqual([])
    const filled=updateChatDocuments(b,[docB])
    const reopened=parseChat(serializeChat(filled))
    expect(reopened.documents).toEqual([docB])
    const back=selectChatConversation(reopened,'legacy-current')
    expect(back.documents).toEqual([docA])
    expect(createChatConversation(back,43).documents).toEqual([])
    const removed=updateChatDocuments(back,[])
    expect(selectChatConversation(parseChat(serializeChat(removed)), 'chat-42').documents).toEqual([docB])
    expect(mergeChatReply(serializeChat(removed),serializeChat(back),serializeChat(back))).toBeNull()
  })
  it('上游仅保留合法来源引用，工具不将原始载荷写进消息',()=>{
    const ref={nodeId:'source',portId:'out-text',runId:'run',assetId:'a',versionId:'v',contentHash:'sha256:'+'a'.repeat(64)}
    const saved=parseChat(JSON.stringify({messages:[
      {role:'user',content:'问题',inputRefs:[{...ref,raw:'secret'},{...ref,contentHash:'fake'}]},
      {role:'assistant',content:'答案',completion:'complete',agentSteps:[
        {name:'lookup',status:'done',args:{password:'secret'}},{name:'bad',status:'other'}
      ]}
    ]}))
    expect(saved.messages[0].inputRefs).toEqual([ref])
    expect(saved.messages[1].agentSteps).toEqual([{name:'lookup',status:'done'}])
    expect(serializeChat(saved)).not.toContain('secret')
    expect(editChatMessage(saved,0,'改写')?.messages[0].inputRefs).toBeUndefined()
  })
  it('旧固定输出和消息版本在解析及重存时移除，输出最近完整回复', () => {
    const raw = JSON.parse(legacyText)
    raw.delivery = { versionId: 'old', sessionId: 'legacy-current', content: '第一答' }
    raw.messages[1].deliveryVersion = 'old'
    const data = parseChat(JSON.stringify(raw))
    expect(chatOutputText(data)).toBe('第二答')
    expect(serializeChat(data)).not.toMatch(/"delivery"|"deliveryVersion"/)
    raw.messages[3].completion = 'streaming'
    expect(chatOutputText(parseChat(JSON.stringify(raw)))).toBe('第一答')
  })
})

describe('O06 会话级输出', () => {
  const freeze = {action:'chat.output.freeze' as const,sessionId:'legacy-current',index:1,expectedUpdatedAt:0,expectedVersion:null}
  it('只冻结已有完整消息；重新生成、改写、切换和重开不覆盖原版本，过期恢复和重放均拒绝',()=>{
    const original=parseChat(legacyText), first=changeChatOutput(original,freeze)!
    const version=activeChatConversation(first).outputPolicy!.versionId
    expect(chatOutputText(first)).toBe('第一答')
    expect(changeChatOutput(first,freeze)).toBeNull()
    expect(chatOutputText(prepareChatRegeneration(first,1)!)).toBe('第一答')
    const edited=editChatMessage(first,0,'全新分支')!
    const other=parseChat(serializeChat(createChatConversation(edited,44)))
    expect(chatOutputText(other)).toBe('')
    expect(changeChatOutput(other,{action:'chat.output.auto',sessionId:freeze.sessionId,expectedVersion:version})).toBeNull()
    expect(chatOutputText(selectChatConversation(other,freeze.sessionId))).toBe('第一答')
    const second=changeChatOutput(first,{...freeze,index:3,expectedVersion:version})!
    const nextVersion=activeChatConversation(second).outputPolicy!.versionId
    expect(nextVersion).not.toBe(version)
    expect(changeChatOutput(second,{action:'chat.output.auto',sessionId:freeze.sessionId,expectedVersion:version})).toBeNull()
    const auto=changeChatOutput(second,{action:'chat.output.auto',sessionId:freeze.sessionId,expectedVersion:nextVersion})!
    expect(chatOutputText(auto)).toBe('第二答')
    expect(changeChatOutput(auto,freeze)).toBeNull()
    expect(changeChatOutput(auto,{...freeze,expectedVersion:activeChatConversation(auto).outputPolicy!.versionId})).not.toBeNull()
  })
  it('排除用户、未完成回复、过期会话、旧修订和跨会话快照',()=>{
    const current=parseChat(legacyText)
    for(const change of [{index:0},{index:20},{index:-1},{sessionId:'other'},{expectedUpdatedAt:1}])
      expect(changeChatOutput(current,{...freeze,...change})).toBeNull()
    for(const partial of [{completion:'streaming'},{agentSteps:[{name:'lookup',status:'running'}]}]){
      const raw=JSON.parse(legacyText);Object.assign(raw.messages[3],partial)
      const data=parseChat(JSON.stringify(raw));expect(changeChatOutput(data,{...freeze,index:3})).toBeNull()
      expect(chatOutputText(data)).toBe('第一答')
    }
    const snapshot=JSON.parse(serializeChat(changeChatOutput(current,freeze)!))
    snapshot.conversations[0].outputPolicy.sessionId='other'
    expect(chatOutputText(parseChat(JSON.stringify(snapshot)))).toBe('第二答')
  })
  it('晚到的同会话回复不会撤销新的下游选择，恢复自动后读取完成回复',()=>{
    const current=parseChat(legacyText), frozen=changeChatOutput(current,freeze)!
    const completed=updateActiveChatConversation(current,[...current.messages,{role:'assistant',content:'新回复',completion:'complete'}])
    const merged=mergeChatReply(serializeChat(frozen),serializeChat(current),serializeChat(completed))
    expect(merged).not.toBeNull()
    const saved=parseChat(merged!), v=activeChatConversation(saved).outputPolicy!.versionId
    expect(chatOutputText(saved)).toBe('第一答')
    expect(chatOutputText(changeChatOutput(saved,{action:'chat.output.auto',sessionId:freeze.sessionId,expectedVersion:v})!)).toBe('新回复')
  })
})
