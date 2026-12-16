import { describe, expect, it } from 'vitest'
import {
  activeChatConversation,
  chatConversations,
  createChatConversation,
  editChatMessage,
  parseChat,
  updateChatDocuments,
  mergeChatReply,
  pinChatReply,
  releaseChatReply,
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
  it('固定回复保存独立版本；重生成、改写、新建会话、恢复不替换交付；旧版本无法释放新版',()=>{
    const original=parseChat(legacyText)
    const target={sessionId:'legacy-current',index:1,expectedUpdatedAt:0,expectedVersion:null}
    const first=pinChatReply(original,target)!
    expect(first.delivery?.content).toBe('第一答')
    const firstId=first.delivery!.versionId
    expect(pinChatReply(first,target)).toBeNull()
    expect(chatOutputText(prepareChatRegeneration(first,1)!)).toBe('第一答')
    const edited=editChatMessage(first,0,'全新分支')!
    expect(chatOutputText(parseChat(serializeChat(createChatConversation(edited,44))))).toBe('第一答')
    const second=pinChatReply(first,{...target,index:3,expectedUpdatedAt:activeChatConversation(first).updatedAt,expectedVersion:firstId})!
    expect(second.delivery?.versionId).not.toEqual(firstId)
    expect(releaseChatReply(second,firstId)).toBeNull()
    expect(chatOutputText(releaseChatReply(second,second.delivery!.versionId)!)).toEqual('第二答')
  })
  it('排除用户、未完成回复、过期会话与旧修订，自动输出也不使用半句',()=>{
    const target={sessionId:'legacy-current',index:1,expectedUpdatedAt:0,expectedVersion:null}
    const current=parseChat(legacyText)
    expect(pinChatReply(current,{...target,index:0})).toBeNull()
    expect(pinChatReply(current,{...target,sessionId:'other'})).toBeNull()
    expect(pinChatReply(current,{...target,expectedUpdatedAt:1})).toBeNull()
    for (const partial of [{completion:'streaming'},{agentSteps:[{name:'lookup',status:'running'}]}]){
      const raw=JSON.parse(legacyText)
      Object.assign(raw.messages[3],partial)
      const data=parseChat(JSON.stringify(raw))
      expect(pinChatReply(data,{...target,index:3})).toBeNull()
      expect(chatOutputText(data)).toBe('第一答')
    }
  })
})
