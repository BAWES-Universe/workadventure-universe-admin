/*
 * The chat in a Brick's website bubble (item 73). Served on Universe's address by app/w/[key] and framed by the company's
 * page. No account and no cookie: nothing is kept before "Start chatting", then one random token in this browser.
 * Everything a visitor or a company wrote is set as text, never as HTML.
 */
(function () {
  'use strict';

  var config = JSON.parse(document.getElementById('brick').textContent);
  var lang = config.lang === 'ar' ? 'ar' : 'en';
  var company = config.company;
  var brick = config.name;
  var api = '/api/website/' + encodeURIComponent(config.key);
  var tokenKey = 'universe-brick:' + config.key;
  var pendingKey = tokenKey + ':send';
  var FILE_BYTES_MAX = 15 * 1024 * 1024;
  var TURN_BYTES_MAX = 40 * 1024 * 1024;
  var FILES_MAX = 10;

  var possessive = company + (/s$/i.test(company) ? '’' : '’s');
  var months = function (n) {
    if (lang !== 'ar') return n === 1 ? '1 month' : n + ' months';
    if (n === 1) return 'شهر واحد';
    if (n === 2) return 'شهرين';
    return n + (n <= 10 ? ' أشهر' : ' شهرًا');
  };

  var WORDS = {
    en: {
      tag: 'AI BRICK',
      runBy: 'Run by ' + company + ' on Universe',
      more: 'More',
      close: 'Close',
      minimise: 'Minimise',
      talk: 'Talk to a person',
      del: 'Delete this chat',
      privacy: possessive + ' privacy notice',
      how: 'How Bricks work',
      howText:
        'A Brick is a helper in Universe. ' + company + ' set this one up and chose what it may use to answer. It can’t send, book or change anything. To reach a person, tap “Talk to a person”.',
      hello: 'Hi, I’m ' + brick + ', the helper for ' + company + '. Ask me a question.',
      before: 'Before you start',
      notPerson: 'You’re talking to an AI Brick, not a person. You can ask for a person at any time.',
      receive: company + ' and Universe receive what you write here.',
      noAccount: 'No account needed. You can delete this chat from the bubble at any time. Anything you send to the team stays with them.',
      start: 'Start chatting',
      noteLabel: 'Universe’s note:',
      note: 'nothing is saved until you start. Then Universe keeps this chat for up to ' + months(config.keepMonths) + '.',
      today: 'Today',
      aiBrick: 'AI Brick',
      write: 'Write a message',
      send: 'Send',
      addFile: 'Add a file',
      remove: 'Remove',
      mistakes: 'AI can make mistakes.',
      inChat: 'in this chat, not with the team',
      withTeam: 'sent to the team',
      checkTitle: 'Check what goes to the team',
      to: 'To',
      toTeam: company + ' team, in their chat in Universe',
      question: 'Your question',
      thisChat: function (n) {
        return 'This chat (' + n + (n === 1 ? ' message)' : ' messages)');
      },
      email: 'Your email, so the team can reply (optional)',
      emailBad: 'Check that email address, or leave it empty.',
      questionEmpty: 'Write your question first.',
      nothingGoes: 'Nothing goes until you tap Send.',
      sendTeam: 'Send to the team',
      notNow: 'Not now',
      sending: 'Sending…',
      sentTo: 'Sent to the ' + company + ' team’s chat in Universe',
      partQuestion: 'your question',
      partChat: 'this chat',
      partFiles: 'your files',
      partEmail: 'your email',
      received: 'Received by ' + company,
      hasIt: 'The team has your question.',
      unsure: 'Not sure it reached the team yet',
      unsureText: 'The connection dropped after you tapped Send. Checking that same request, so nothing goes twice.',
      checking: 'Checking with ' + company + '…',
      checkAgain: 'Check again',
      failed: 'Couldn’t send to the team',
      failedText: function (withChat) {
        return possessive + ' side turned it down, so your question' + (withChat ? ' and this chat' : '') + ' did not go. Nothing was sent.';
      },
      tryAgain: 'Try again',
      deleteTitle: 'Delete this chat?',
      deleteText: 'This deletes the chat you see in this bubble, and Universe’s copy of it.',
      countsKept: 'So that limits still work, Universe keeps, for up to a year, a count of what was sent from your network address (stored scrambled), with none of your words.',
      sentCopy: function (when) {
        return 'You sent a copy to the ' + company + ' team ' + when + '. Deleting here does not remove the team’s copy. It stays with them. ';
      },
      onDate: function (date) {
        return 'on ' + date;
      },
      todayWord: 'today',
      saysHow: ['', ' says how they keep it.'],
      keep: 'Keep',
      deleteFailed: 'Couldn’t delete it just now. Try again.',
      limit: 'You’ve reached ' + brick + '’s reply limit for now',
      limitText: 'Try again later, or send your question to the team.',
      limitAt: function (when) {
        return 'Try again after ' + when + ', or send your question to the team.';
      },
      later: 'Try again later',
      noAnswer: 'Couldn’t answer just now',
      noAnswerText: 'Your message is kept here.',
      writing: 'Still writing that answer…',
      cantStart: 'Couldn’t start the chat. Try again in a moment.',
      tooBig: 'That file is too large.',
      missed: 'Didn’t reach the team',
      addAgain: 'Add it again',
      tooBigTeam: 'Too big for the team’s chat',
      addSmaller: 'Add a smaller one',
      goneText: function (names) {
        return names + ' is no longer kept, so nothing was sent. Add it again.';
      },
      tooMany: 'That’s as many files as one message can take.',
      fileLater: 'Try again later.',
      fileFailed: 'Couldn’t add that file.',
      noRoom: 'No more files can be added here.',
    },
    ar: {
      tag: 'ذكاء اصطناعي',
      runBy: 'تديره ' + company,
      more: 'المزيد',
      close: 'إغلاق',
      minimise: 'تصغير',
      talk: 'تحدّث مع شخص',
      del: 'احذف هذه المحادثة',
      privacy: 'إشعار خصوصية ' + company,
      how: 'كيف تعمل الـBricks',
      howText:
        'الـBrick مساعد على Universe. أعدّت ' + company + ' هذا المساعد واختارت ما يستخدمه للإجابة. لا يستطيع إرسال شيء أو حجزه أو تغييره. للتحدث مع شخص اضغط «تحدّث مع شخص».',
      hello: 'مرحبًا، أنا ' + brick + '، مساعد ' + company + '. اسألني ما تريد.',
      before: 'قبل أن تبدأ',
      notPerson: 'أنت تتحدث مع Brick يعمل بالذكاء الاصطناعي، وليس مع شخص. يمكنك طلب التحدث مع شخص في أي وقت.',
      receive: 'تستقبل ' + company + ' وUniverse ما تكتبه هنا.',
      noAccount: 'لا حاجة إلى حساب. يمكنك حذف هذه المحادثة من الفقاعة في أي وقت. وما ترسله إلى الفريق يبقى لديهم.',
      start: 'ابدأ المحادثة',
      noteLabel: 'ملاحظة من Universe:',
      note: 'لا يُحفظ شيء قبل أن تبدأ. بعد ذلك يحتفظ Universe بهذه المحادثة لمدة تصل إلى ' + months(config.keepMonths) + '.',
      today: 'اليوم',
      aiBrick: 'ذكاء اصطناعي',
      write: 'اكتب رسالة',
      send: 'إرسال',
      addFile: 'أضف ملفًا',
      remove: 'إزالة',
      mistakes: 'قد يخطئ الذكاء الاصطناعي.',
      inChat: 'في هذه المحادثة، وليس لدى الفريق',
      withTeam: 'أُرسل إلى الفريق',
      checkTitle: 'راجع ما سيُرسل إلى الفريق',
      to: 'إلى',
      toTeam: 'فريق ' + company + '، في محادثتهم على Universe',
      question: 'سؤالك',
      thisChat: function (n) {
        return 'هذه المحادثة (عدد الرسائل: ' + n + ')';
      },
      email: 'بريدك الإلكتروني ليتمكن الفريق من الرد (اختياري)',
      emailBad: 'تحقق من البريد الإلكتروني، أو اتركه فارغًا.',
      questionEmpty: 'اكتب سؤالك أولًا.',
      nothingGoes: 'لن يُرسل شيء قبل أن تضغط إرسال.',
      sendTeam: 'أرسل إلى الفريق',
      notNow: 'ليس الآن',
      sending: 'جارٍ الإرسال…',
      sentTo: 'أُرسل إلى محادثة فريق ' + company + ' على Universe',
      partQuestion: 'سؤالك',
      partChat: 'هذه المحادثة',
      partFiles: 'ملفاتك',
      partEmail: 'بريدك الإلكتروني',
      received: 'استلمت ' + company + ' رسالتك',
      hasIt: 'سؤالك لدى الفريق.',
      unsure: 'لسنا متأكدين بعد من وصولها إلى الفريق',
      unsureText: 'انقطع الاتصال بعد أن ضغطت إرسال. نتحقق من الطلب نفسه، فلا يُرسل شيء مرتين.',
      checking: 'جارٍ التحقق مع ' + company + '…',
      checkAgain: 'تحقق مجددًا',
      failed: 'تعذّر الإرسال إلى الفريق',
      failedText: function (withChat) {
        return 'رفضت جهة ' + company + ' الطلب، فلم يُرسل سؤالك' + (withChat ? ' ولا هذه المحادثة' : '') + '. لم يُرسل شيء.';
      },
      tryAgain: 'حاول مجددًا',
      deleteTitle: 'هل تحذف هذه المحادثة؟',
      deleteText: 'يحذف هذا المحادثة التي تراها في هذه الفقاعة، ونسخة Universe منها.',
      countsKept: 'كي تبقى الحدود فعّالة، يحتفظ Universe لمدة تصل إلى سنة بعدد ما أُرسل من عنوان شبكتك (مخزّنًا بصورة مشفّرة)، دون أي من كلماتك.',
      sentCopy: function (when) {
        return 'أرسلت نسخة إلى فريق ' + company + ' ' + when + '. الحذف هنا لا يزيل نسخة الفريق، فهي تبقى لديهم. ';
      },
      onDate: function (date) {
        return 'بتاريخ ' + date;
      },
      todayWord: 'اليوم',
      saysHow: ['ويوضح ', ' كيف يحتفظون بها.'],
      keep: 'أبقِها',
      deleteFailed: 'تعذّر الحذف الآن. حاول مجددًا.',
      limit: 'بلغت حد الردود من ' + brick + ' حاليًا',
      limitText: 'حاول لاحقًا، أو أرسل سؤالك إلى الفريق.',
      limitAt: function (when) {
        return 'حاول بعد ' + when + '، أو أرسل سؤالك إلى الفريق.';
      },
      later: 'حاول لاحقًا',
      noAnswer: 'تعذّر الرد الآن',
      noAnswerText: 'رسالتك محفوظة هنا.',
      writing: 'ما زال يكتب الرد…',
      cantStart: 'تعذّر بدء المحادثة. حاول بعد قليل.',
      tooBig: 'هذا الملف كبير جدًا.',
      missed: 'لم يصل إلى الفريق',
      addAgain: 'أضفه مرة أخرى',
      tooBigTeam: 'أكبر من أن تستقبله محادثة الفريق',
      addSmaller: 'أضف ملفًا أصغر',
      goneText: function (names) {
        return 'لم يعد ' + names + ' محفوظًا، فلم يُرسل شيء. أضفه مرة أخرى.';
      },
      tooMany: 'هذا أقصى عدد من الملفات في رسالة واحدة.',
      fileLater: 'حاول لاحقًا.',
      fileFailed: 'تعذّرت إضافة هذا الملف.',
      noRoom: 'لا يمكن إضافة مزيد من الملفات هنا.',
    },
  };
  var t = WORDS[lang];
  var hello = config.hello || t.hello;

  // ------------------------------------------------------------------------------------------------------------------
  // What is kept in this browser: the token (from "Start chatting" on), and a send to the team not yet confirmed
  // ------------------------------------------------------------------------------------------------------------------
  var memory = {};
  function stored(name) {
    try {
      return window.localStorage.getItem(name);
    } catch (e) {
      return memory[name] || null;
    }
  }
  function store(name, value) {
    if (value === null) delete memory[name];
    else memory[name] = value;
    try {
      if (value === null) window.localStorage.removeItem(name);
      else window.localStorage.setItem(name, value);
    } catch (e) {
      // Storage blocked: the chat lasts as long as the page
    }
  }

  var state = {
    token: stored(tokenKey),
    full: !!config.full,
    loading: false,
    starting: false,
    messages: [],
    sentFiles: {},
    missed: {}, // files that did not reach the team, by id: { id, why, requestId, sending }
    sentAt: null,
    sentToTeam: false,
    pending: [],
    uploading: 0,
    uploadingBytes: 0,
    draft: '',
    replying: false,
    retry: null,
    limit: null,
    menu: false,
    overlay: null, // 'check' | 'delete' | 'how'
    send: null, // the send to the team: { phase, payload }
    error: '',
  };
  var limitTimer = null;
  var checkTimer = null;
  var checks = 0;

  function uid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    var bytes = window.crypto.getRandomValues(new Uint8Array(16));
    return Array.prototype.map.call(bytes, function (b) {
      return (b + 256).toString(16).slice(1);
    }).join('');
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Talking to Universe (its own address) and to the server that writes the replies
  // ------------------------------------------------------------------------------------------------------------------
  function call(url, options) {
    options = options || {};
    options.credentials = 'omit';
    return window.fetch(url, options).then(function (response) {
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (body) {
          return { status: response.status, ok: response.ok, body: body };
        });
    });
  }
  var auth = function () {
    return { Authorization: 'Bearer ' + state.token };
  };
  var asJson = function (url, body, headers) {
    var all = { 'Content-Type': 'application/json' };
    for (var name in headers || {}) all[name] = headers[name];
    return call(url, { method: 'POST', headers: all, body: JSON.stringify(body) });
  };

  function forget() {
    state.token = null;
    state.messages = [];
    state.pending = [];
    state.uploading = 0;
    state.uploadingBytes = 0;
    state.loading = false;
    state.error = '';
    state.sentFiles = {};
    state.missed = {};
    state.sentAt = null;
    state.sentToTeam = false;
    state.send = null;
    state.limit = null;
    state.retry = null;
    state.replying = false;
    state.overlay = null;
    state.draft = '';
    clearTimeout(limitTimer);
    clearTimeout(checkTimer);
    store(tokenKey, null);
    store(pendingKey, null);
  }

  function load() {
    if (!state.token) return render();
    var token = state.token;
    state.loading = true;
    render();
    call(api + '/chat', { headers: auth() })
      .then(function (answer) {
        if (state.token !== token) return;
        state.loading = false;
        if (answer.status === 404) forget();
        else if (answer.ok) {
          state.messages = answer.body.messages;
          atTeam(answer.body);
          if (answer.body.handoff && answer.body.handoff.state === 'received') state.sentAt = answer.body.handoff.at;
          // A send that was never confirmed is checked again, with the very same request
          resume();
        }
        render();
      })
      .catch(function () {
        if (state.token !== token) return;
        state.loading = false;
        render();
      });
  }

  /** What the team has of this chat, as Universe says it now. */
  function atTeam(body) {
    state.sentToTeam = body.sentToTeam;
    state.sentFiles = {};
    (body.sentFiles || []).forEach(function (id) {
      state.sentFiles[id] = true;
    });
    state.missed = {};
    (body.missedFiles || []).forEach(function (file) {
      state.missed[file.id] = file;
    });
  }

  /** Asked again after something went to the team with files: one of them may not have got there. */
  function refreshTeam() {
    var token = state.token;
    call(api + '/chat', { headers: auth() })
      .then(function (answer) {
        if (state.token !== token || !answer.ok) return;
        atTeam(answer.body);
        render();
      })
      .catch(function () {});
  }

  /** Only that file goes again: it is uploaded, then sent to the team by itself. */
  function addAgain(missed, file) {
    var token = state.token;
    state.error = '';
    if (file.size > FILE_BYTES_MAX) {
      state.error = t.tooBig;
      return render();
    }
    missed.sending = true;
    render();
    var failed = function (text) {
      if (state.token !== token) return;
      missed.sending = false;
      state.error = text;
      render();
    };
    var headers = auth();
    headers['Content-Type'] = file.type || 'application/octet-stream';
    headers['X-File-Name'] = encodeURIComponent(file.name);
    call(api + '/files', { method: 'POST', headers: headers, body: file })
      .then(function (answer) {
        if (state.token !== token) return;
        if (!answer.ok) return failed(answer.body.code === 'no_room' ? t.noRoom : answer.status === 413 ? t.tooBig : answer.status === 429 ? t.fileLater : t.fileFailed);
        var body = { key: config.key, token: token, requestId: uid(), question: '', includeChat: false, email: '', files: [answer.body.id], again: { requestId: missed.requestId, fileId: missed.id } };
        return asJson(config.botServerUrl + '/api/website-brick/handoff', body).then(function (sent) {
          if (state.token !== token) return;
          if (sent.status === 429) return failed(t.fileLater);
          // Universe says what became of it; a send it recorded and has not finished is tried again by itself
          refreshTeam();
        });
      })
      .catch(function () {
        failed(t.fileFailed);
        refreshTeam();
      });
  }

  /** A send to the team that was never confirmed, taken up again with the very same request. False when there is none. */
  function resume() {
    var waiting = stored(pendingKey);
    if (!state.token || !waiting) return false;
    state.overlay = 'check';
    state.menu = false;
    if (state.send && (state.send.phase === 'sending' || state.send.phase === 'unsure')) return true;
    var payload;
    try {
      payload = JSON.parse(waiting);
    } catch (e) {
      store(pendingKey, null);
      state.overlay = null;
      return false;
    }
    state.send = { phase: 'unsure', payload: payload };
    clearTimeout(checkTimer);
    checks = 0;
    deliver();
    return true;
  }

  function startChat() {
    if (state.starting) return;
    state.starting = true;
    state.error = '';
    render();
    asJson(api + '/visitors', { site: config.site, lang: lang })
      .then(function (answer) {
        state.starting = false;
        if (answer.ok && answer.body.token) {
          state.token = answer.body.token;
          store(tokenKey, state.token);
        } else state.error = t.cantStart;
        render();
        focusFirst('textarea');
      })
      .catch(function () {
        state.starting = false;
        state.error = t.cantStart;
        render();
      });
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Replies
  // ------------------------------------------------------------------------------------------------------------------
  function say(text) {
    text = (text || '').trim();
    var files = state.pending.slice();
    if (state.loading || state.replying || state.limit || state.uploading || (!text && !files.length)) return;
    var turn = { turnId: uid(), text: text, files: files };
    state.messages.push({
      from: 'visitor',
      text: text,
      files: files.map(function (file) {
        return { id: file.id, name: file.name };
      }),
      at: new Date().toISOString(),
    });
    state.pending = [];
    state.draft = '';
    state.overlay = null;
    state.send = null;
    reply(turn, 0);
  }

  function reply(turn, waits) {
    var token = state.token;
    state.replying = true;
    state.retry = null;
    render();
    var failed = function () {
      if (state.token !== token) return;
      state.replying = false;
      state.retry = turn;
      render();
    };
    asJson(config.botServerUrl + '/api/website-brick/reply', {
      key: config.key,
      token: token,
      turnId: turn.turnId,
      message: turn.text,
      files: turn.files.map(function (file) {
        return file.id;
      }),
    })
      .then(function (answer) {
        // A chat deleted while the answer was written shows nothing of it
        if (state.token !== token) return;
        if (answer.body.code === 'chat_gone') {
          forget();
          return render();
        }
        if (answer.body.busy && waits < 20) {
          return setTimeout(function () {
            if (state.token === token) reply(turn, waits + 1);
          }, 3000);
        }
        if (!answer.ok || (!answer.body.reply && !answer.body.limit)) return failed();
        state.replying = false;
        if (answer.body.limit) {
          // A time that already passed holds nothing: the same message can be sent again
          if (answer.body.limit.resetsAt && new Date(answer.body.limit.resetsAt).getTime() <= Date.now()) state.retry = turn;
          else limited(answer.body.limit);
        } else state.messages.push({ from: 'brick', text: answer.body.reply, files: [], at: new Date().toISOString() });
        render();
      })
      .catch(failed);
  }

  function limited(limit) {
    state.limit = { resetsAt: limit.resetsAt };
    clearTimeout(limitTimer);
    var wait = limit.resetsAt ? new Date(limit.resetsAt).getTime() - Date.now() : 0;
    if (wait > 0 && wait < 2147483647) {
      limitTimer = setTimeout(function () {
        state.limit = null;
        render();
      }, wait);
    }
  }

  function when(iso) {
    var date = new Date(iso);
    var options = { hour: 'numeric', minute: '2-digit' };
    if (date.getTime() - Date.now() > 20 * 3600000) {
      options.day = 'numeric';
      options.month = 'short';
    }
    return date.toLocaleString(lang, options);
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Files
  // ------------------------------------------------------------------------------------------------------------------
  function addFiles(list) {
    var token = state.token;
    state.error = '';
    var total = state.pending.reduce(function (sum, file) {
      return sum + file.size;
    }, state.uploadingBytes);
    Array.prototype.forEach.call(list, function (file) {
      if (state.pending.length + state.uploading >= FILES_MAX) return (state.error = t.tooMany);
      if (file.size > FILE_BYTES_MAX || total + file.size > TURN_BYTES_MAX) return (state.error = t.tooBig);
      total += file.size;
      state.uploading += 1;
      state.uploadingBytes += file.size;
      /** False when the chat this file was added to is gone. */
      var done = function () {
        if (state.token !== token) return false;
        state.uploading -= 1;
        state.uploadingBytes -= file.size;
        return true;
      };
      var headers = auth();
      headers['Content-Type'] = file.type || 'application/octet-stream';
      headers['X-File-Name'] = encodeURIComponent(file.name);
      call(api + '/files', { method: 'POST', headers: headers, body: file })
        .then(function (answer) {
          if (!done()) return;
          if (answer.ok) state.pending.push(answer.body);
          else state.error = answer.body.code === 'no_room' ? t.noRoom : answer.status === 413 ? t.tooBig : answer.status === 429 ? t.fileLater : t.fileFailed;
          render();
        })
        .catch(function () {
          if (!done()) return;
          state.error = t.fileFailed;
          render();
        });
    });
    render();
  }

  function chatFiles() {
    var all = [];
    state.messages.forEach(function (message) {
      (message.files || []).forEach(function (file) {
        all.push(file);
      });
    });
    return all;
  }

  function namesOf(ids) {
    return chatFiles()
      .filter(function (file) {
        return ids.indexOf(file.id) !== -1;
      })
      .map(function (file) {
        return file.name;
      })
      .join(', ');
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Talk to a person
  // ------------------------------------------------------------------------------------------------------------------
  function openCheck() {
    // A new form would give the same question a new identity, and it could then reach the team twice
    if (resume()) {
      render();
      return focusFirst('.card button');
    }
    var last = '';
    state.messages.forEach(function (message) {
      if (message.from === 'visitor' && message.text) last = message.text;
    });
    state.overlay = 'check';
    state.menu = false;
    // Nothing is ticked for the visitor
    state.send = { phase: 'check', question: last.slice(0, 4000), includeChat: false, files: {}, email: '', error: '' };
    render();
    focusFirst('.card textarea');
  }

  function sendToTeam() {
    var send = state.send;
    if (!send.question.trim()) {
      send.error = t.questionEmpty;
      return render();
    }
    var email = send.email.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      send.error = t.emailBad;
      return render();
    }
    var payload = {
      key: config.key,
      requestId: uid(),
      question: send.question.trim(),
      includeChat: send.includeChat,
      files: Object.keys(send.files).filter(function (id) {
        return send.files[id];
      }),
      email: email,
    };
    state.send = { phase: 'sending', payload: payload };
    // Kept until the team's side answers, so a closed page checks the same request and sends nothing twice
    store(pendingKey, JSON.stringify(payload));
    checks = 0;
    deliver();
    render();
  }

  function deliver() {
    var send = state.send;
    var token = state.token;
    if (!send || !send.payload) return;
    var payload = send.payload;
    var body = { token: token };
    for (var name in payload) body[name] = payload[name];
    var settle = function (phase) {
      if (state.token !== token || state.send !== send) return;
      send.phase = phase;
      clearTimeout(checkTimer);
      if (phase === 'unsure') {
        if (checks++ < 5) checkTimer = setTimeout(deliver, 4000 * checks);
      } else {
        store(pendingKey, null);
        if (phase === 'received') {
          state.sentToTeam = true;
          state.sentAt = new Date().toISOString();
          payload.files.forEach(function (id) {
            state.sentFiles[id] = true;
          });
          if (payload.files.length) refreshTeam();
        }
      }
      render();
    };
    asJson(config.botServerUrl + '/api/website-brick/handoff', body)
      .then(function (answer) {
        if (answer.body.code === 'chat_gone') {
          if (state.token === token) {
            forget();
            render();
          }
          return;
        }
        if (answer.body.state === 'received') return settle('received');
        if (answer.body.state === 'refused') return settle('failed');
        // Turned away before anything was recorded: nothing went
        if (answer.status >= 400 && answer.status < 500 && answer.status !== 409 && answer.status !== 408) {
          // A file that is no longer kept is named
          if (answer.body.code === 'file_gone') send.gone = answer.body.files || [];
          return settle('failed');
        }
        settle('unsure');
      })
      .catch(function () {
        settle('unsure');
      });
  }

  function notNow() {
    state.overlay = null;
    state.send = null;
    clearTimeout(checkTimer);
    store(pendingKey, null);
    render();
  }

  function deleteChat() {
    var token = state.token;
    state.error = '';
    call(api + '/chat', { method: 'DELETE', headers: auth() })
      .then(function (answer) {
        if (state.token !== token) return;
        if (answer.ok || answer.status === 404) forget();
        else state.error = t.deleteFailed;
        render();
      })
      .catch(function () {
        if (state.token !== token) return;
        state.error = t.deleteFailed;
        render();
      });
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Drawing
  // ------------------------------------------------------------------------------------------------------------------
  function h(tag, attrs) {
    var node = document.createElement(tag);
    for (var name in attrs || {}) {
      var value = attrs[name];
      if (value === null || value === undefined || value === false) continue;
      if (name.slice(0, 2) === 'on') node.addEventListener(name.slice(2), value);
      else if (name === 'class') node.className = value;
      else if (name === 'value' || name === 'checked' || name === 'disabled') node[name] = value;
      else node.setAttribute(name, value === true ? '' : value);
    }
    for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }
  function append(node, child) {
    if (child === null || child === undefined || child === false || child === '') return;
    if (Array.isArray(child)) return child.forEach(function (one) {
      append(node, one);
    });
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  var button = function (label, onclick, extra) {
    return h('button', { type: 'button', class: 'btn' + (extra ? ' ' + extra : ''), onclick: onclick }, label);
  };
  var external = function (href, label, cls) {
    return h('a', { href: href, target: '_blank', rel: 'noopener noreferrer', class: cls }, label);
  };
  var note = function (kind, title, text) {
    return h('div', { class: 'note ' + kind, role: 'status' }, h('b', {}, title), text);
  };

  function close() {
    window.parent.postMessage({ universeBrick: config.key, type: 'close' }, config.site);
  }

  function header() {
    var chatting = !!state.token;
    return h(
      'div',
      { class: 'top' },
      h('div', { class: 'av', 'aria-hidden': 'true' }),
      h('div', { class: 'who' }, h('b', {}, brick, h('span', { class: 'tag' }, t.tag)), h('small', {}, t.runBy)),
      chatting &&
        h(
          'button',
          {
            type: 'button',
            class: 'ib',
            'data-id': 'more',
            'aria-label': t.more,
            'aria-expanded': String(state.menu),
            onclick: function () {
              state.menu = !state.menu;
              render();
            },
          },
          '⋯',
        ),
      h('button', { type: 'button', class: 'ib', 'data-id': 'close', 'aria-label': state.full ? t.close : t.minimise, onclick: close }, state.full ? '✕' : '–'),
      state.menu &&
        h(
          'div',
          { class: 'menu' },
          h('button', { type: 'button', onclick: openCheck }, t.talk),
          h('button', { type: 'button', onclick: show('delete') }, t.del),
          config.privacyUrl && external(config.privacyUrl, t.privacy),
          h('button', { type: 'button', onclick: show('how') }, t.how),
        ),
    );
  }

  function show(overlay) {
    return function () {
      state.overlay = overlay;
      state.menu = false;
      state.error = '';
      render();
      focusFirst('.card button');
    };
  }
  function hide() {
    state.overlay = null;
    render();
    focusFirst('textarea');
  }

  function consent() {
    return [
      h(
        'div',
        { class: 'body', role: 'log' },
        h('div', { class: 'msg', dir: 'auto' }, hello),
        state.overlay === 'how'
          ? howCard()
          : h(
              'div',
              { class: 'card consent' },
              h('h2', {}, t.before),
              h(
                'ul',
                { class: 'list' },
                [t.notPerson, t.receive, t.noAccount].map(function (line) {
                  return h('li', {}, h('span', { 'aria-hidden': 'true' }, '›'), line);
                }),
              ),
              h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn primary wide', 'data-id': 'start', disabled: state.starting, onclick: startChat }, t.start)),
              state.error && h('p', { class: 'error', role: 'alert' }, state.error),
            ),
      ),
      h(
        'div',
        { class: 'fine note-universe' },
        h('b', {}, t.noteLabel),
        ' ' + t.note,
        h('br'),
        config.privacyUrl && [external(config.privacyUrl, t.privacy), ' · '],
        h('button', { type: 'button', class: 'link', onclick: show('how') }, t.how),
      ),
    ];
  }

  function howCard() {
    return h('div', { class: 'card consent' }, h('h2', {}, t.how), h('p', {}, t.howText), h('div', { class: 'row' }, button(t.close, hide)));
  }

  function fileBubble(file) {
    var type = (file.name.split('.').pop() || '').toUpperCase().slice(0, 6);
    var missed = state.missed[file.id];
    if (missed && !missed.sending) return missedBubble(file, missed);
    return h(
      'div',
      { class: 'file' },
      h('i', { 'aria-hidden': 'true' }),
      h('div', {}, file.name, h('small', {}, type + ' · ' + (missed ? t.sending : state.sentFiles[file.id] ? t.withTeam : t.inChat))),
    );
  }

  function missedBubble(file, missed) {
    var big = missed.why === 'too_big';
    var pick = h('input', {
      type: 'file',
      hidden: true,
      'data-again': file.id,
      onchange: function () {
        if (pick.files && pick.files[0]) addAgain(missed, pick.files[0]);
      },
    });
    return h(
      'div',
      { class: 'file missed' },
      h('i', { 'aria-hidden': 'true' }),
      h(
        'div',
        {},
        file.name,
        h('small', { class: 'bad' }, big ? t.tooBigTeam : t.missed),
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            onclick: function () {
              pick.click();
            },
          },
          big ? t.addSmaller : t.addAgain,
        ),
        pick,
      ),
    );
  }

  function transcript() {
    var first = state.messages[0];
    var day = !first || new Date(first.at).toDateString() === new Date().toDateString() ? t.today : new Date(first.at).toLocaleDateString(lang, { day: 'numeric', month: 'short' });
    var out = [
      h('div', { class: 'sys' }, day + ' · ' + t.aiBrick + ' · ', h('button', { type: 'button', onclick: openCheck }, t.talk)),
      h('div', { class: 'msg', dir: 'auto' }, hello),
    ];
    state.messages.forEach(function (message) {
      (message.files || []).forEach(function (file) {
        out.push(fileBubble(file));
      });
      if (message.text) out.push(h('div', { class: 'msg' + (message.from === 'visitor' ? ' me' : ''), dir: 'auto' }, message.text));
    });
    return out;
  }

  function chips() {
    var asked = state.messages.some(function (message) {
      return message.from === 'visitor';
    });
    return h(
      'div',
      { class: 'chips' },
      !asked &&
        config.questions.map(function (question) {
          return h(
            'button',
            {
              type: 'button',
              class: 'chip',
              dir: 'auto',
              onclick: function () {
                say(question);
              },
            },
            question,
          );
        }),
      config.link && external(config.link.url, h('span', { dir: 'auto' }, config.link.label), 'chip'),
      h('button', { type: 'button', class: 'chip', onclick: openCheck }, t.talk),
    );
  }

  function checkCard() {
    var send = state.send;
    var out = [h('div', { class: 'msg me' }, t.talk)];
    if (send.phase === 'check') {
      var files = chatFiles();
      var field = function (id, name, tag, attrs) {
        attrs.id = id;
        attrs['data-id'] = id;
        attrs.class = 'field';
        attrs.value = send[name];
        attrs.oninput = function (event) {
          send[name] = event.target.value;
        };
        return h(tag, attrs);
      };
      var tick = function (id, label, checked, change) {
        return h(
          'label',
          { class: 'tick' },
          h('input', {
            type: 'checkbox',
            'data-id': id,
            checked: checked,
            onchange: function (event) {
              change(event.target.checked);
            },
          }),
          h('span', {}, label),
        );
      };
      out.push(
        h(
          'div',
          { class: 'card' },
          h('h2', {}, t.checkTitle),
          h('div', { class: 'to' }, h('span', {}, t.to), h('b', {}, t.toTeam)),
          h('label', { class: 'lab', for: 'question' }, t.question),
          field('question', 'question', 'textarea', { rows: '2', maxlength: '4000', dir: 'auto' }),
          state.messages.length > 0 &&
            tick('chat', t.thisChat(state.messages.length), send.includeChat, function (on) {
              send.includeChat = on;
            }),
          files.map(function (file) {
            return tick('file-' + file.id, file.name, !!send.files[file.id], function (on) {
              send.files[file.id] = on;
            });
          }),
          h('label', { class: 'lab', for: 'email' }, t.email),
          field('email', 'email', 'input', { type: 'email', maxlength: '254', placeholder: 'name@mail.example', autocomplete: 'email', dir: 'ltr' }),
          send.error && h('p', { class: 'error', role: 'alert' }, send.error),
          h('p', {}, t.nothingGoes),
          h('div', { class: 'row' }, button(t.sendTeam, sendToTeam, 'primary'), button(t.notNow, notNow)),
        ),
      );
    } else if (send.phase === 'sending') {
      out.push(h('div', { class: 'sys', role: 'status' }, t.sending));
    } else if (send.phase === 'received') {
      var parts = [t.partQuestion];
      if (send.payload.includeChat) parts.push(t.partChat);
      if (send.payload.files.length) parts.push(t.partFiles);
      if (send.payload.email) parts.push(t.partEmail);
      out.push(h('div', { class: 'sys' }, t.sentTo + ': ' + parts.join(lang === 'ar' ? '، ' : ', ')), note('good', t.received, t.hasIt));
    } else if (send.phase === 'unsure') {
      out.push(
        note('warn', t.unsure, t.unsureText),
        h('div', { class: 'sys' }, t.checking),
        h(
          'div',
          { class: 'row' },
          button(t.checkAgain, function () {
            checks = 0;
            deliver();
          }),
          // The request stays kept: it is checked again when the bubble is next opened
          button(t.notNow, function () {
            state.overlay = null;
            state.send = null;
            clearTimeout(checkTimer);
            render();
          }),
        ),
      );
    } else {
      out.push(
        note('bad', t.failed, send.gone && send.gone.length ? t.goneText(namesOf(send.gone)) : t.failedText(send.payload.includeChat)),
        h(
          'div',
          { class: 'row' },
          button(
            t.tryAgain,
            function () {
              var before = send.payload;
              var files = {};
              before.files.forEach(function (id) {
                if ((send.gone || []).indexOf(id) === -1) files[id] = true;
              });
              // What they had ticked, for them to look at again before anything goes
              state.send = { phase: 'check', question: before.question, includeChat: before.includeChat, files: files, email: before.email, error: '' };
              render();
            },
            'primary',
          ),
          button(t.notNow, notNow),
        ),
      );
    }
    return out;
  }

  function deleteCard() {
    var today = state.sentAt && new Date(state.sentAt).toDateString() === new Date().toDateString();
    return h(
      'div',
      { class: 'card' },
      h('h2', {}, t.deleteTitle),
      h('p', {}, t.deleteText),
      h('p', {}, t.countsKept),
      state.sentToTeam &&
        h(
          'p',
          {},
          t.sentCopy(today ? t.todayWord : state.sentAt ? t.onDate(new Date(state.sentAt).toLocaleDateString(lang, { day: 'numeric', month: 'short' })) : ''),
          config.privacyUrl && [t.saysHow[0], external(config.privacyUrl, t.privacy), t.saysHow[1]],
        ),
      state.error && h('p', { class: 'error', role: 'alert' }, state.error),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn danger', 'data-id': 'delete', onclick: deleteChat }, t.del), button(t.keep, hide)),
    );
  }

  function chat() {
    if (state.overlay === 'delete') {
      return [h('div', { class: 'body end' }, deleteCard()), h('div', { class: 'fine' }, t.mistakes)];
    }
    var body = h('div', { class: 'body', role: 'log', 'aria-live': 'polite' });
    if (state.loading) append(body, h('div', { class: 'sys' }, '…'));
    else if (state.overlay === 'check') {
      append(body, [transcript().slice(1), checkCard()]);
    } else {
      append(body, transcript());
      if (state.replying) append(body, h('div', { class: 'msg typing', 'aria-label': t.writing }, '…'));
      else if (state.limit) {
        append(body, [
          note('warn', t.limit, state.limit.resetsAt ? t.limitAt(when(state.limit.resetsAt)) : t.limitText),
          h('div', { class: 'row' }, button(t.sendTeam, openCheck, 'primary')),
        ]);
      } else if (state.retry) {
        var turn = state.retry;
        append(body, [
          note('bad', t.noAnswer, t.noAnswerText),
          h(
            'div',
            { class: 'row' },
            button(
              t.tryAgain,
              function () {
                reply(turn, 0);
              },
              'primary',
            ),
            button(t.talk, openCheck),
          ),
        ]);
      } else append(body, chips());
      if (state.overlay === 'how') append(body, howCard());
    }

    var composer = h('textarea', {
      rows: '1',
      'data-id': 'write',
      dir: 'auto',
      placeholder: state.limit ? t.later : t.write,
      'aria-label': t.write,
      disabled: !!state.limit,
      value: state.draft,
      oninput: function (event) {
        state.draft = event.target.value;
      },
      onkeydown: function (event) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          say(state.draft);
        }
      },
    });
    var picker =
      config.filesOn &&
      h('input', {
        type: 'file',
        multiple: true,
        class: 'hidden',
        tabindex: '-1',
        'aria-hidden': 'true',
        onchange: function (event) {
          addFiles(event.target.files);
          event.target.value = '';
        },
      });
    return [
      body,
      (state.pending.length > 0 || state.uploading > 0 || state.error) &&
        h(
          'div',
          { class: 'pending' },
          state.pending.map(function (file) {
            var bubble = fileBubble(file);
            bubble.appendChild(
              h(
                'button',
                {
                  type: 'button',
                  'aria-label': t.remove + ' ' + file.name,
                  onclick: function () {
                    state.pending.splice(state.pending.indexOf(file), 1);
                    render();
                  },
                },
                '✕',
              ),
            );
            return bubble;
          }),
          state.uploading > 0 && h('div', { class: 'sys' }, '…'),
          state.error && h('p', { class: 'error', role: 'alert' }, state.error),
        ),
      h(
        'form',
        {
          class: 'comp',
          onsubmit: function (event) {
            event.preventDefault();
            say(state.draft);
          },
        },
        picker,
        config.filesOn &&
          h(
            'button',
            {
              type: 'button',
              class: 'ib',
              'data-id': 'attach',
              'aria-label': t.addFile,
              disabled: !!state.limit,
              onclick: function () {
                picker.click();
              },
            },
            '📎',
          ),
        composer,
        h(
          'button',
          {
            type: 'button',
            class: 'send',
            'data-id': 'send',
            'aria-label': t.send,
            disabled: !!state.limit || state.replying || state.loading,
            onclick: function () {
              say(state.draft);
            },
          },
          h('span', { 'aria-hidden': 'true' }, '➤'),
        ),
      ),
      h(
        'div',
        { class: 'fine' },
        t.mistakes + ' ',
        h('button', { type: 'button', onclick: show('delete') }, t.del),
      ),
    ];
  }

  var panel = document.getElementById('panel');
  function render() {
    // Keeps the keyboard where it was across a redraw
    var active = document.activeElement;
    var held = active && active.getAttribute && active.getAttribute('data-id');
    var caret = held && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    panel.textContent = '';
    append(panel, [header(), state.token ? chat() : consent()]);
    var body = panel.querySelector('.body');
    if (body && state.token && state.overlay !== 'delete') body.scrollTop = body.scrollHeight;
    if (held) {
      var again = panel.querySelector('[data-id="' + held + '"]');
      if (again) {
        again.focus();
        if (caret) {
          try {
            again.setSelectionRange(caret[0], caret[1]);
          } catch (e) {
            // An email field has no caret to set
          }
        }
      }
    }
  }

  function focusFirst(selector) {
    var node = panel.querySelector(selector);
    if (node) node.focus();
  }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (state.menu) {
        state.menu = false;
        render();
        focusFirst('[data-id="more"]');
      } else close();
      return;
    }
    if (event.key !== 'Tab') return;
    var reachable = Array.prototype.filter.call(panel.querySelectorAll('button, a[href], textarea, input'), function (node) {
      return !node.disabled && node.getAttribute('tabindex') !== '-1';
    });
    if (!reachable.length) return;
    var first = reachable[0];
    var last = reachable[reachable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  window.addEventListener('message', function (event) {
    if (event.origin !== config.site || event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.universeBrick !== config.key) return;
    state.full = !!data.full;
    // Opened again: a send that was never confirmed is shown and checked
    if (data.type === 'open' && !state.loading && !state.send) resume();
    render();
    if (data.type === 'open') focusFirst(state.token ? 'textarea' : '[data-id="start"]');
  });

  load();
  focusFirst('[data-id="start"]');
})();
