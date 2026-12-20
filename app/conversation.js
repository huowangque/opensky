// A new desktop frame can drown out a correction to the previous answer.
// Recognize only explicit conversation cues. An ambiguous follow-up, a visual
// question or a request to act still goes through the normal desktop path.
const followUps = [
  /^(?:what|which (?:one|option|name)) did (?:i|you|we) (?:just |originally )?(?:say|ask|mean|mention|choose|pick|recommend|call|decide|discuss)\b/,
  /^what (?:was|were) (?:my|your|our) (?:last|previous|original|first) (?:answer|question|message|choice)\b/,
  /^(?:what were we (?:talking about|discussing)|do you remember what (?:i|we) (?:said|asked|discussed))\b/,
  /^(?:can you )?(?:repeat|rephrase|explain|summarize) (?:that answer|your (?:last |previous )?(?:answer|reply)|our conversation)\b/,
  /^(?:(?:no|actually|sorry)[, ]+)?(?:i (?:meant|was (?:asking|talking) about|had that backwards)|that(?:'s| is) not what i (?:meant|asked)|you misunderstood (?:me|my question))\b/,
  /^why (?:did you |do you (?:keep )?)(?:misunderstand|misread) (?:me|my question)\b/,
];
const zhFollowUps = [
  /^(?:我|你|咱们|我们)(?:刚才|刚刚|之前|上一轮)(?:说|问|回答|提到|推荐|选|决定|聊)(?:的|了|过)?(?:是)?(?:什么|哪个|哪一个|哪些)/,
  /^(?:上一次|上一轮|上一个)(?:的)?(?:回答|问题|消息|选择|方案|结果)(?:是什么|是哪个)?/,
  /^(?:你记得|还记得)(?:我|我们)(?:刚才|之前)?(?:说|问|聊)(?:的|了)?(?:什么|内容)/,
  /^(?:能?再说一遍|重复一遍|换个说法|再解释一下|总结一下)(?:刚才|刚刚|上一轮|那个回答|你的回答|我们)?/,
  /^(?:不对|不是|其实|抱歉)[，, ]*(?:我是说|我刚才说的是|我指的是|你理解错了|不是这个意思)/,
  /^为什么(?:你)?(?:总是|老是|一直)?(?:理解错|看错|弄错)/,
];
const visual =
  /\b(?:screen|screenshot|display|visible|selected|highlighted|window|tab|page|link|button|dialog|menu|field|panel|cursor|icon|sidebar|error|heading|document|image|on the (?:left|right))\b/;
const action =
  /\b(?:click|press|select|open|close|launch|switch|scroll|type|copy|paste|move|drag|search|show|point|read|send|save|delete|run|play|do it|do that|try again|go to|bring up|navigate|take me|fill in)\b/;
const zhVisual =
  /屏幕|截图|画面|桌面|窗口|标签页|按钮|输入框|对话框|菜单|页面|报错|提示|侧边栏|左边|右边|上面|下面/;
const zhAction =
  /点击|点按|打开|关闭|切换|滚动|滑动|输入|打字|复制|粘贴|拖动|搜索|发送|保存|删除|运行|继续|重试|再试一次|帮我|执行/;

function conversation(text, history, preferences) {
  if (typeof text !== "string" || !history.length) return;
  const question = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ");
  if (
    visual.test(question) ||
    action.test(question) ||
    zhVisual.test(question) ||
    zhAction.test(question) ||
    (!followUps.some((pattern) => pattern.test(question)) &&
      !zhFollowUps.some((pattern) => pattern.test(question)))
  )
    return;
  return [
    {
      role: "system",
      content: [
        "Answer briefly from the conversation. Use the user's latest correction to resolve references, even if it contradicts an earlier answer. If the conversation does not say, ask for clarification. No current screen or desktop actions are available for this reply.",
        preferences,
      ]
        .filter(Boolean)
        .join("\n"),
    },
    ...history,
    { role: "user", content: text },
  ];
}
module.exports = { conversation };
