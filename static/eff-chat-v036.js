/* eff-chat-v036：聊天气泡（Chat Bubbles）特效逻辑
   改写自 dsh-design-studio/assets/motion/m-chat.html 的 <script data-comp>，
   原创适配到「智汇账」吉祥物对话面板。
   只加演出：示例记账对话（对方打字三点 → 我方「记了一笔午餐」）+ 入场弹簧由 CSS 负责；
   真实发消息仍走 script.js 现有的 mascotSendChat()（表单 submit 已由它接管，不改后端）。 */
(() => {
  "use strict";

  const KEY = "eff-chat-v036-seeded";
  // 记账场景示例文案：先对方问候，再我方回一句
  const SEED = [
    { role: "assistant", text: "今天记了几笔呀？", typing: 700, hold: 1500 },
    { role: "user", text: "记了一笔午餐", typing: 600, hold: 0 },
  ];

  function ready() {
    const body = document.getElementById("mascot-chat-body");
    if (!body) {
      return false;
    }
    // 已有历史（刷新续聊）时不插入示例，避免打断续聊
    try {
      if (sessionStorage.getItem(KEY)) {
        return true;
      }
    } catch (e) {
      /* 隐私模式下 sessionStorage 不可用，照样演出 */
    }
    if (body.querySelector(".mascot-msg")) {
      try {
        sessionStorage.setItem(KEY, "1");
      } catch (e) {}
      return true;
    }
    try {
      sessionStorage.setItem(KEY, "1");
    } catch (e) {}

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const appendMessage =
      typeof window.mascotAppendMessage === "function"
        ? window.mascotAppendMessage
        : null;
    const appendTyping =
      typeof window.mascotAppendTyping === "function"
        ? window.mascotAppendTyping
        : null;
    const empty = document.getElementById("mascot-chat-empty");
    if (empty) {
      empty.remove();
    }

    (async () => {
      for (const item of SEED) {
        if (item.role === "assistant") {
          // 对方：先三点打字，停顿后换成正文（与真实流式一致）
          if (appendTyping) {
            const typing = appendTyping();
            await sleep(item.typing || 700);
            if (typing && typing.parentNode) {
              typing.parentNode.removeChild(typing);
            }
            if (item.hold) {
              await sleep(item.hold);
            }
          }
        }
        if (appendMessage) {
          appendMessage(item.role, item.text);
        }
        if (item.role === "user" && appendTyping) {
          // 我方发完后，对方短暂三点示意「正在听」，随后由真实对话接管
          await sleep(item.typing || 600);
        }
      }
    })();
    return true;
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ready, { once: true });
  } else {
    ready();
  }
})();
