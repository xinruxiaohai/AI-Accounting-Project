/* eff-send-v036：纸飞机发送逻辑（改写自 send-fly.html 的 <script data-comp>）
   注释原样保留；只做视觉层，不拦 event / 不 preventDefault / 不碰原业务函数。
   按下压扁蓄力 → 松手纸飞机弧线飞出+尾迹 → 胶囊收圆变成功色 → 对勾+扩散细环 → 停 1.3s 弹回。 */
(() => {
  'use strict';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const BOUND = 'effSendBound';

  // 纸飞机发送逻辑：点击放飞 → 收成圆并画对勾 → 停一下弹回。支持一页多个实例。
  const SF_HTML =
    '<svg class="sf-trail" viewBox="0 0 128 86" aria-hidden="true"><path d="M8 76 Q46 52 104 14"/><path d="M18 82 Q56 60 92 34" opacity=".32"/></svg>' +
    '<button class="sf-btn" type="button" aria-label="发送">' +
    '<svg class="sf-plane" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.4 3.2a.8.8 0 0 0-.86-.14L3.1 10.6a.8.8 0 0 0 .06 1.48l6.4 2.15 2.16 6.4a.8.8 0 0 0 1.48.06l8.34-16.6a.8.8 0 0 0-.14-.89z"/><path fill="rgba(0,0,0,.18)" d="M9.56 14.23 20.6 3.7 12.1 19.8z"/></svg>' +
    '<span class="sf-txt">发送</span>' +
    '<svg class="sf-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 12.6 10 17l8.5-9.2"/></svg>' +
    '</button><span class="sf-ring" aria-hidden="true"></span>';

  const instances = [];

  // 在给定的 wrap 节点上跑完整时间线（源按钮或影子按钮共用）
  function play(wrap, onReset) {
    const btn = wrap.querySelector('.sf-btn');
    let ts = [];
    const clear = () => { ts.forEach(clearTimeout); ts = []; };
    const reset = () => {
      clear();
      wrap.classList.remove('is-press', 'is-fly', 'is-shrink', 'is-done');
      btn.setAttribute('aria-label', wrap.dataset.sfLabel || '发送');
      if (onReset) onReset();
    };
    wrap.sfReset = reset;
    if (reduced) {
      // 减少动效：停在待发胶囊态，不飞不出对勾
      wrap.classList.remove('is-press');
      return;
    }
    wrap.classList.add('is-fly');
    ts.push(setTimeout(() => wrap.classList.add('is-shrink'), 160));
    ts.push(setTimeout(() => {
      wrap.classList.remove('is-fly');
      wrap.classList.add('is-done');
      btn.setAttribute('aria-label', '已' + (wrap.dataset.sfLabel || '发送'));
    }, 540));
    ts.push(setTimeout(reset, 1820));
  }

  function makeInstance(host, opts) {
    if (host.dataset[BOUND] === '1') return;
    host.dataset[BOUND] = '1';

    const wrap = document.createElement('div');
    wrap.className = 'c-send-fly';
    wrap.dataset.comp = 'send-fly';
    wrap.dataset.sfLabel = opts.label;
    wrap.innerHTML = SF_HTML;
    const btn = wrap.querySelector('.sf-btn');
    const txt = wrap.querySelector('.sf-txt');

    // 尺寸取原按钮的真实测量值（只覆盖视觉，不改布局）
    const rect = host.getBoundingClientRect();
    const w = Math.max(44, Math.round(rect.width) || 58);
    const h = Math.round(rect.height) || 34;
    wrap.style.setProperty('--sf-w', w + 'px');
    wrap.style.setProperty('--sf-h', h + 'px');
    wrap.querySelector('.sf-trail').style.margin = (-Math.round(h * 1.46)) + 'px 0 0 -18px';
    txt.textContent = opts.label;
    btn.setAttribute('aria-label', opts.label);
    // 原按钮本体隐藏，视觉由包裹层承担；业务函数不依赖它的可见性
    host.style.display = 'none';
    host.insertAdjacentElement('afterend', wrap);

    let busy = false;

    const fire = () => {
      if (busy) return;
      busy = true;
      // 原逻辑必须走：host.click() 触发 script.js 里的 submit / mascotSendChat
      host.click();
      const finish = () => { busy = false; };
      if (opts.ghost) {
        // 反馈提交成功后弹窗立刻关闭：把胶囊克隆到固定定位层，让动画完整播完
        const r = wrap.getBoundingClientRect();
        const ghost = wrap.cloneNode(true);
        ghost.classList.remove('is-press');
        ghost.classList.add('is-ghost');
        ghost.style.setProperty('--sf-w', Math.round(r.width) + 'px');
        ghost.style.setProperty('--sf-h', Math.round(r.height) + 'px');
        ghost.style.left = Math.round(r.left) + 'px';
        ghost.style.top = Math.round(r.top) + 'px';
        ghost.style.width = Math.round(r.width) + 'px';
        ghost.style.height = Math.round(r.height) + 'px';
        document.body.appendChild(ghost);
        play(ghost, () => { ghost.remove(); finish(); });
      } else {
        play(wrap, finish);
      }
    };

    // 只挂视觉监听；不 stopPropagation、不 preventDefault
    host.addEventListener('pointerdown', () => wrap.classList.add('is-press'));
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev =>
      host.addEventListener(ev, () => wrap.classList.remove('is-press')));
    // 代理点按：原按钮 display:none 后不可点，转而在视觉按钮上触发原按钮的 click
    btn.addEventListener('click', fire);

    // 回车键提交：script.js 的 textarea keydown 已经会调 mascotSendChat() 真正发消息，
    // 这里只补纸飞机动画（playOnly，不再 host.click()，否则会重复发一条）。
    if (host.id === 'mascot-chat-send') {
      const input = document.getElementById('mascot-chat-input');
      if (input) {
        input.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.isComposing || busy) return;
          // script.js 在 keydown 里同步发消息；下一帧播动画，视觉与消息一致
          setTimeout(() => {
            if (busy) return;
            busy = true;
            play(wrap, () => { busy = false; });
          }, 0);
        });
      }
    }
    instances.push({ host, wrap, opts, fire });
  }

  function boot() {
    makeInstance(document.getElementById('mascot-chat-send'), { label: '发送', ghost: false });
    makeInstance(document.getElementById('feedback-submit'), { label: '提交', ghost: true });
    window.__effSendV036 = {
      installed: () => instances.length > 0,
      instances: () => instances.map(x => ({
        id: x.host.id,
        cls: x.wrap.className,
        label: x.wrap.querySelector('.sf-txt').textContent
      })),
      fire: (id) => { const it = instances.find(x => x.host.id === id); if (it) it.fire(); }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
