/* Glaud Mini App. No build step, no frameworks. All DOM is built with createElement/textContent
   (no innerHTML anywhere), so server data and note markdown can never inject markup. */
(function () {
  'use strict';

  var tg = (window.Telegram && window.Telegram.WebApp) || null;
  var initData = (tg && tg.initData) || '';
  var inTelegram = !!initData;
  if (!inTelegram) document.documentElement.classList.add('browser');
  var loginAttempt = null, loginTimer = null, uploadState = null;
  var emailLogin = { email: '', sent: false, waiting: false, error: '' };
  var accessRequest = { open: false, sent: false, waiting: false, email: '', name: '', reason: '', error: '', status: '' };
  function b(en, zh) { return S.lang === 'zh' ? zh : en; }
  function shellConsent() {
    try { return window.parent !== window && window.parent.kus98 && window.parent.kus98.consent; } catch (_) { return null; }
  }

  var RUNNING = ['queued', 'decoding', 'transcribing', 'analyzing'];
  var STYLES = ['auto', 'summary', 'minutes', 'interview', 'class'];
  var EXPORTS = [['md', 'Markdown', 'md'], ['docx', 'Word', 'docx'], ['txt', 'Text', 'txt']];
  var PALETTE = ['#2481cc', '#e0762b', '#2f9e6b', '#a35bd1', '#d6477a', '#9a8a1c', '#3aa6b9', '#7a8794'];

  // ---------------------------------------------------------------- languages
  // UI languages (ISO 639-1), each shown in its own name. 'zh' is the default.
  var LANGS = ['zh', 'en', 'ja', 'ko', 'fr', 'es', 'de'];
  var LANG_NAMES = { zh: '中文', en: 'English', ja: '日本語', ko: '한국어', fr: 'Français', es: 'Español', de: 'Deutsch' };
  var LOCALES = { zh: 'zh-CN', en: 'en-GB', ja: 'ja-JP', ko: 'ko-KR', fr: 'fr-FR', es: 'es-ES', de: 'de-DE' };
  var LANG_ALIASES = { jp: 'ja', kr: 'ko', cn: 'zh' };

  // 'zh-CN', 'en_GB', 'JP' ... -> one of LANGS, or null (same rules as the bot's /lang).
  function normLang(v) {
    if (typeof v !== 'string') return null;
    v = v.trim().toLowerCase().replace(/_/g, '-');
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(v)) return null;
    var base = v.split('-')[0];
    base = LANG_ALIASES[base] || base;
    return LANGS.indexOf(base) >= 0 ? base : null;
  }
  // Telegram language_code -> UI language: missing or empty -> zh, any other language -> en.
  function langFromTelegram(code) {
    if (typeof code !== 'string' || !code.trim()) return 'zh';
    return normLang(code) || 'en';
  }

  // ---------------------------------------------------------------- strings
  var T = {
    zh: {
      app: 'Glaud', back: '返回',
      empty_title: '还没有录音',
      empty_body: '把录音、视频或会议文件发送（或转发）给 Glaud 机器人，转写完成后会出现在这里。',
      st_queued: '排队中', st_decoding: '解码中', st_transcribing: '转写中', st_analyzing: '分析中',
      st_done: '已完成', st_failed: '失败',
      eta: '预计约 {n} 分钟', notes_n: '{n} 份笔记', speakers_n: '{n} 位说话人', untitled: '未命名录音',
      open_tg_title: '请从 Telegram 里的 Glaud 机器人打开',
      open_tg_hint: '在 Telegram 中打开 Glaud 机器人，点击底部菜单按钮或“Open in Glaud”。',
      denied_title: '暂未开通使用权限',
      denied_body: '抱歉，你的 Telegram 账号目前不在 Glaud 的使用名单里。如需使用，请联系管理员。',
      expired_title: '会话已过期', expired_body: '请关闭后从 Telegram 里的 Glaud 机器人重新打开。',
      net_error: '网络开小差了，请稍后重试', retry: '重试',
      err_generic: '操作失败，请稍后重试', err_busy: '任务正在处理中，请稍后再试',
      loading: '加载中…', not_found: '没有找到这个任务',
      duration: '时长', language: '语言', created: '创建', speakers: '说话人',
      tab_notes: '笔记', tab_transcript: '逐字稿',
      no_notes: '还没有笔记。', no_notes_warn: '暂时没有 AI 笔记，可以在下面生成。',
      analyzing_notes: '正在生成新笔记，通常需要一两分钟…',
      new_notes: '生成新笔记', style: '风格', ask_label: '你想要什么？（可选）',
      ask_ph: '例如：只列出行动项，并标注负责人', make_notes: '生成笔记', making: '已提交…',
      notes_started: '已开始生成笔记',
      sty_auto: '自动', sty_summary: '摘要', sty_minutes: '会议纪要', sty_interview: '访谈', sty_class: '课堂笔记', sty_verbatim: '逐字稿',
      search_ph: '搜索逐字稿', matches: '{n} 处匹配', no_matches: '没有匹配内容', no_transcript: '逐字稿还没有准备好。',
      rename: '点击重命名', rename_ph: '说话人名称', save: '保存', cancel: '取消', renamed: '已重命名', name_bad: '名称不能超过 40 个字符',
      export: '导出', exporting: '正在准备…', export_failed: '导出失败，请稍后重试',
      del: '删除这个任务', del_confirm: '确定删除这个任务吗？录音、逐字稿和笔记都会被删除，无法恢复。', deleted: '已删除',
      progress_wait: '正在处理，完成后 Telegram 机器人会通知你。',
      failed_title: '处理失败',
      e_unsupported_format: '这个文件格式暂不支持。请发送常见的音频或视频文件（如 mp3、m4a、wav、mp4）。',
      e_decode_failed: '文件无法解码，可能已损坏或不是有效的音视频。请换一个文件再试。',
      e_too_long: '录音太长，超过了处理上限（约 4 小时）。请剪短后再发送。',
      e_asr_failed: '语音转写失败了。请稍后重新发送这个文件。',
      e_diarization_failed: '说话人区分失败了。请稍后重新发送这个文件。',
      e_gpu_busy: '服务器一直在忙，这次没能排上处理。请稍后重新发送这个文件。',
      e_timeout: '处理超时了。请稍后重新发送，或把录音分段后再发。',
      e_no_speech: '这段录音里没有识别到语音。',
      e_analysis_unavailable: 'AI 笔记暂时不可用，请稍后再试。',
      notes_failed: '新笔记没有生成：',
      e_internal: '服务器出了点问题，我们会尽快修复。请稍后重试。',
      w_analysis_unavailable: 'AI 笔记暂时不可用，逐字稿已就绪。',
      w_no_speech: '这段录音里没有识别到语音。',
      w_other: '提示：{c}',
      lang_zh: '中文', lang_en: '英语', lang_ja: '日语', lang_ko: '韩语', lang_fr: '法语', lang_es: '西班牙语', lang_de: '德语', lang_yue: '粤语', lang_mixed: '混合'
    },
    en: {
      app: 'Glaud', back: 'Back',
      empty_title: 'No recordings yet',
      empty_body: 'Send or forward a recording, video or meeting file to the Glaud bot. It will show up here when it is processed.',
      st_queued: 'Queued', st_decoding: 'Decoding', st_transcribing: 'Transcribing', st_analyzing: 'Analyzing',
      st_done: 'Done', st_failed: 'Failed',
      eta: 'about {n} min', notes_n: '{n} notes', speakers_n: '{n} speakers', untitled: 'Untitled recording',
      open_tg_title: 'Open this from the Glaud bot in Telegram',
      open_tg_hint: 'Open the Glaud bot in Telegram and tap the menu button or "Open in Glaud".',
      denied_title: 'No access yet',
      denied_body: 'Sorry, your Telegram account is not on the Glaud access list yet. Please contact the administrator.',
      expired_title: 'Session expired', expired_body: 'Please close this and reopen it from the Glaud bot in Telegram.',
      net_error: 'Network problem, please try again shortly', retry: 'Retry',
      err_generic: 'That did not work, please try again', err_busy: 'The job is busy, please try again shortly',
      loading: 'Loading…', not_found: 'This job was not found',
      duration: 'Duration', language: 'Language', created: 'Created', speakers: 'Speakers',
      tab_notes: 'Notes', tab_transcript: 'Transcript',
      no_notes: 'No notes yet.', no_notes_warn: 'No AI notes yet. You can generate some below.',
      analyzing_notes: 'Writing new notes, this usually takes a minute or two…',
      new_notes: 'New notes', style: 'Style', ask_label: 'What do you want? (optional)',
      ask_ph: 'e.g. only list action items with owners', make_notes: 'Create notes', making: 'Submitted…',
      notes_started: 'Writing notes',
      sty_auto: 'Auto', sty_summary: 'Summary', sty_minutes: 'Minutes', sty_interview: 'Interview', sty_class: 'Class notes', sty_verbatim: 'Verbatim',
      search_ph: 'Search transcript', matches: '{n} matches', no_matches: 'No matches', no_transcript: 'The transcript is not ready yet.',
      rename: 'Tap to rename', rename_ph: 'Speaker name', save: 'Save', cancel: 'Cancel', renamed: 'Renamed', name_bad: 'Names can be at most 40 characters',
      export: 'Export', exporting: 'Preparing…', export_failed: 'Export failed, please try again',
      del: 'Delete this job', del_confirm: 'Delete this job? The recording, transcript and notes will be removed and cannot be recovered.', deleted: 'Deleted',
      progress_wait: 'Working on it. The Telegram bot will message you when it is ready.',
      failed_title: 'Processing failed',
      e_unsupported_format: 'This file format is not supported. Please send a common audio or video file (mp3, m4a, wav, mp4…).',
      e_decode_failed: 'The file could not be decoded. It may be damaged or not real audio/video. Please try another file.',
      e_too_long: 'The recording is too long (limit is about 4 hours). Please trim it and send it again.',
      e_asr_failed: 'Speech recognition failed. Please send the file again in a little while.',
      e_diarization_failed: 'Speaker separation failed. Please send the file again in a little while.',
      e_gpu_busy: 'The server stayed busy and could not get to this file. Please send it again later.',
      e_timeout: 'Processing timed out. Please send it again later, or split the recording.',
      e_no_speech: 'No speech was detected in this recording.',
      e_analysis_unavailable: 'AI notes are unavailable right now. Please try again later.',
      notes_failed: 'The new notes were not created: ',
      e_internal: 'Something went wrong on our side. Please try again later.',
      w_analysis_unavailable: 'AI notes are unavailable; the transcript is ready.',
      w_no_speech: 'No speech was detected in this recording.',
      w_other: 'Note: {c}',
      lang_zh: 'Chinese', lang_en: 'English', lang_ja: 'Japanese', lang_ko: 'Korean', lang_fr: 'French', lang_es: 'Spanish', lang_de: 'German', lang_yue: 'Cantonese', lang_mixed: 'Mixed'
    },
    ja: {
      app: 'Glaud',
      back: '戻る', empty_title: 'まだ録音がありません', empty_body: '録音、動画、会議ファイルをGlaudボットに送信（または転送）してください。処理が終わるとここに表示されます。',
      st_queued: '待機中', st_decoding: 'デコード中', st_transcribing: '文字起こし中',
      st_analyzing: '分析中', st_done: '完了', st_failed: '失敗',
      eta: '約{n}分', notes_n: 'ノート{n}件', speakers_n: '話者{n}人',
      untitled: '無題の録音', open_tg_title: 'TelegramのGlaudボットから開いてください', open_tg_hint: 'TelegramでGlaudボットを開き、下部のメニューボタンまたは「Glaudで開く」をタップしてください。',
      denied_title: 'まだ利用権限がありません', denied_body: '申し訳ありません。お使いのTelegramアカウントはGlaudの利用リストにまだ載っていません。管理者にお問い合わせください。', expired_title: 'セッションの有効期限が切れました',
      expired_body: 'いったん閉じて、TelegramのGlaudボットからもう一度開いてください。', net_error: 'ネットワークに問題があります。しばらくしてからもう一度お試しください', retry: '再試行',
      err_generic: '操作に失敗しました。もう一度お試しください', err_busy: 'ジョブを処理中です。しばらくしてからもう一度お試しください', loading: '読み込み中…',
      not_found: 'このジョブが見つかりません', duration: '長さ', language: '言語',
      created: '作成', speakers: '話者', tab_notes: 'ノート',
      tab_transcript: '文字起こし', no_notes: 'ノートはまだありません。', no_notes_warn: 'AIノートはまだありません。下から作成できます。',
      analyzing_notes: '新しいノートを作成中です。通常1〜2分かかります…', new_notes: '新しいノート', style: 'スタイル',
      ask_label: 'ご要望（任意）', ask_ph: '例：アクションアイテムだけを担当者付きで一覧にする', make_notes: 'ノートを作成',
      making: '送信しました…', notes_started: 'ノートの作成を開始しました', sty_auto: '自動',
      sty_summary: '要約', sty_minutes: '議事録', sty_interview: 'インタビュー',
      sty_class: '授業ノート', sty_verbatim: '逐語録', search_ph: '文字起こしを検索',
      matches: '{n}件一致', no_matches: '一致なし', no_transcript: '文字起こしはまだ準備できていません。',
      rename: 'タップして名前を変更', rename_ph: '話者名', save: '保存',
      cancel: 'キャンセル', renamed: '名前を変更しました', name_bad: '名前は40文字以内にしてください',
      export: 'エクスポート', exporting: '準備中…', export_failed: 'エクスポートに失敗しました。もう一度お試しください',
      del: 'このジョブを削除', del_confirm: 'このジョブを削除しますか？録音、文字起こし、ノートがすべて削除され、元に戻せません。', deleted: '削除しました',
      progress_wait: '処理中です。完了するとTelegramボットからお知らせします。', failed_title: '処理に失敗しました', e_unsupported_format: 'このファイル形式には対応していません。一般的な音声または動画ファイル（mp3、m4a、wav、mp4 など）を送ってください。',
      e_decode_failed: 'ファイルをデコードできませんでした。破損しているか、音声・動画ではない可能性があります。別のファイルをお試しください。', e_too_long: '録音が長すぎます（上限は約4時間）。短くしてからもう一度送ってください。', e_asr_failed: '音声認識に失敗しました。しばらくしてからもう一度送ってください。',
      e_diarization_failed: '話者の区別に失敗しました。しばらくしてからもう一度送ってください。', e_gpu_busy: 'サーバーが混み合っていて、今回は処理できませんでした。しばらくしてからもう一度送ってください。', e_timeout: '処理がタイムアウトしました。しばらくしてから送り直すか、録音を分割してください。',
      e_no_speech: 'この録音から音声は検出されませんでした。', e_analysis_unavailable: 'AIノートは現在ご利用いただけません。しばらくしてからもう一度お試しください。', notes_failed: '新しいノートを作成できませんでした：',
      e_internal: 'サーバー側で問題が発生しました。しばらくしてからもう一度お試しください。', w_analysis_unavailable: 'AIノートは利用できませんが、文字起こしは準備できています。', w_no_speech: 'この録音から音声は検出されませんでした。',
      w_other: '注意：{c}', lang_zh: '中国語', lang_en: '英語',
      lang_ja: '日本語', lang_ko: '韓国語', lang_fr: 'フランス語',
      lang_es: 'スペイン語', lang_de: 'ドイツ語', lang_yue: '広東語',
      lang_mixed: '混合'
    },
    ko: {
      app: 'Glaud',
      back: '뒤로', empty_title: '아직 녹음이 없어요', empty_body: '녹음, 동영상, 회의 파일을 Glaud 봇에 보내거나 전달해 주세요. 처리가 끝나면 여기에 나타나요.',
      st_queued: '대기 중', st_decoding: '디코딩 중', st_transcribing: '전사 중',
      st_analyzing: '분석 중', st_done: '완료', st_failed: '실패',
      eta: '약 {n}분', notes_n: '노트 {n}개', speakers_n: '화자 {n}명',
      untitled: '제목 없는 녹음', open_tg_title: 'Telegram의 Glaud 봇에서 열어 주세요', open_tg_hint: 'Telegram에서 Glaud 봇을 열고 하단 메뉴 버튼이나 "Glaud에서 열기"를 눌러 주세요.',
      denied_title: '아직 이용 권한이 없어요', denied_body: '죄송해요. 회원님의 Telegram 계정이 아직 Glaud 이용 목록에 없어요. 관리자에게 문의해 주세요.', expired_title: '세션이 만료됐어요',
      expired_body: '이 창을 닫고 Telegram의 Glaud 봇에서 다시 열어 주세요.', net_error: '네트워크에 문제가 있어요. 잠시 후 다시 시도해 주세요', retry: '다시 시도',
      err_generic: '작업에 실패했어요. 다시 시도해 주세요', err_busy: '작업이 처리 중이에요. 잠시 후 다시 시도해 주세요', loading: '불러오는 중…',
      not_found: '이 작업을 찾을 수 없어요', duration: '길이', language: '언어',
      created: '생성', speakers: '화자', tab_notes: '노트',
      tab_transcript: '전사본', no_notes: '아직 노트가 없어요.', no_notes_warn: '아직 AI 노트가 없어요. 아래에서 만들 수 있어요.',
      analyzing_notes: '새 노트를 만드는 중이에요. 보통 1~2분 걸려요…', new_notes: '새 노트', style: '스타일',
      ask_label: '원하는 내용이 있나요? (선택)', ask_ph: '예: 실행 항목만 담당자와 함께 정리해 줘', make_notes: '노트 만들기',
      making: '제출했어요…', notes_started: '노트를 만들기 시작했어요', sty_auto: '자동',
      sty_summary: '요약', sty_minutes: '회의록', sty_interview: '인터뷰',
      sty_class: '수업 노트', sty_verbatim: '전문 기록', search_ph: '전사본 검색',
      matches: '{n}건 일치', no_matches: '일치하는 내용이 없어요', no_transcript: '전사본이 아직 준비되지 않았어요.',
      rename: '눌러서 이름 바꾸기', rename_ph: '화자 이름', save: '저장',
      cancel: '취소', renamed: '이름을 바꿨어요', name_bad: '이름은 40자 이하여야 해요',
      export: '내보내기', exporting: '준비 중…', export_failed: '내보내기에 실패했어요. 다시 시도해 주세요',
      del: '이 작업 삭제', del_confirm: '이 작업을 삭제할까요? 녹음, 전사본, 노트가 모두 삭제되며 복구할 수 없어요.', deleted: '삭제했어요',
      progress_wait: '처리 중이에요. 끝나면 Telegram 봇이 알려 드려요.', failed_title: '처리에 실패했어요', e_unsupported_format: '지원하지 않는 파일 형식이에요. 일반적인 오디오나 동영상 파일(mp3, m4a, wav, mp4 등)을 보내 주세요.',
      e_decode_failed: '파일을 디코딩할 수 없어요. 손상되었거나 올바른 오디오·동영상이 아닐 수 있어요. 다른 파일로 시도해 주세요.', e_too_long: '녹음이 너무 길어요(한도는 약 4시간). 줄여서 다시 보내 주세요.', e_asr_failed: '음성 인식에 실패했어요. 잠시 후 이 파일을 다시 보내 주세요.',
      e_diarization_failed: '화자 구분에 실패했어요. 잠시 후 이 파일을 다시 보내 주세요.', e_gpu_busy: '서버가 계속 바빠서 이번에는 처리하지 못했어요. 잠시 후 이 파일을 다시 보내 주세요.', e_timeout: '처리 시간이 초과됐어요. 잠시 후 다시 보내거나 녹음을 나누어 보내 주세요.',
      e_no_speech: '이 녹음에서 음성이 감지되지 않았어요.', e_analysis_unavailable: 'AI 노트를 지금은 사용할 수 없어요. 잠시 후 다시 시도해 주세요.', notes_failed: '새 노트를 만들지 못했어요: ',
      e_internal: '서버에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.', w_analysis_unavailable: 'AI 노트는 사용할 수 없지만 전사본은 준비됐어요.', w_no_speech: '이 녹음에서 음성이 감지되지 않았어요.',
      w_other: '참고: {c}', lang_zh: '중국어', lang_en: '영어',
      lang_ja: '일본어', lang_ko: '한국어', lang_fr: '프랑스어',
      lang_es: '스페인어', lang_de: '독일어', lang_yue: '광둥어',
      lang_mixed: '혼합'
    },
    fr: {
      app: 'Glaud',
      back: 'Retour', empty_title: 'Aucun enregistrement pour l\'instant', empty_body: 'Envoyez ou transférez un enregistrement, une vidéo ou un fichier de réunion au bot Glaud. Il apparaîtra ici une fois traité.',
      st_queued: 'En attente', st_decoding: 'Décodage', st_transcribing: 'Transcription',
      st_analyzing: 'Analyse', st_done: 'Terminé', st_failed: 'Échec',
      eta: 'environ {n} min', notes_n: '{n} notes', speakers_n: '{n} intervenants',
      untitled: 'Enregistrement sans titre', open_tg_title: 'Ouvrez ceci depuis le bot Glaud dans Telegram', open_tg_hint: 'Ouvrez le bot Glaud dans Telegram, puis touchez le bouton de menu ou « Ouvrir dans Glaud ».',
      denied_title: 'Pas encore d\'accès', denied_body: 'Désolé, votre compte Telegram ne figure pas encore sur la liste d\'accès de Glaud. Veuillez contacter l\'administrateur.', expired_title: 'Session expirée',
      expired_body: 'Fermez cette page et rouvrez-la depuis le bot Glaud dans Telegram.', net_error: 'Problème de réseau, réessayez dans un instant', retry: 'Réessayer',
      err_generic: 'Cela n\'a pas fonctionné, veuillez réessayer', err_busy: 'La tâche est occupée, réessayez dans un instant', loading: 'Chargement…',
      not_found: 'Cette tâche est introuvable', duration: 'Durée', language: 'Langue',
      created: 'Créé', speakers: 'Intervenants', tab_notes: 'Notes',
      tab_transcript: 'Transcription', no_notes: 'Pas encore de notes.', no_notes_warn: 'Pas encore de notes IA. Vous pouvez en générer ci-dessous.',
      analyzing_notes: 'Rédaction de nouvelles notes, cela prend généralement une à deux minutes…', new_notes: 'Nouvelles notes', style: 'Style',
      ask_label: 'Que souhaitez-vous ? (facultatif)', ask_ph: 'p. ex. lister uniquement les actions avec leurs responsables', make_notes: 'Créer les notes',
      making: 'Envoyé…', notes_started: 'Rédaction des notes en cours', sty_auto: 'Auto',
      sty_summary: 'Résumé', sty_minutes: 'Compte rendu', sty_interview: 'Entretien',
      sty_class: 'Notes de cours', sty_verbatim: 'Verbatim', search_ph: 'Rechercher dans la transcription',
      matches: '{n} résultats', no_matches: 'Aucun résultat', no_transcript: 'La transcription n\'est pas encore prête.',
      rename: 'Touchez pour renommer', rename_ph: 'Nom de l\'intervenant', save: 'Enregistrer',
      cancel: 'Annuler', renamed: 'Renommé', name_bad: 'Les noms ne peuvent pas dépasser 40 caractères',
      export: 'Exporter', exporting: 'Préparation…', export_failed: 'L\'export a échoué, veuillez réessayer',
      del: 'Supprimer cette tâche', del_confirm: 'Supprimer cette tâche ? L\'enregistrement, la transcription et les notes seront supprimés définitivement.', deleted: 'Supprimé',
      progress_wait: 'Traitement en cours. Le bot Telegram vous préviendra quand ce sera prêt.', failed_title: 'Échec du traitement', e_unsupported_format: 'Ce format de fichier n\'est pas pris en charge. Envoyez un fichier audio ou vidéo courant (mp3, m4a, wav, mp4…).',
      e_decode_failed: 'Le fichier n\'a pas pu être décodé. Il est peut-être endommagé ou ce n\'est pas un vrai fichier audio/vidéo. Essayez un autre fichier.', e_too_long: 'L\'enregistrement est trop long (limite : environ 4 heures). Raccourcissez-le et renvoyez-le.', e_asr_failed: 'La reconnaissance vocale a échoué. Renvoyez le fichier dans un moment.',
      e_diarization_failed: 'La séparation des intervenants a échoué. Renvoyez le fichier dans un moment.', e_gpu_busy: 'Le serveur est resté occupé et n\'a pas pu traiter ce fichier. Renvoyez-le plus tard.', e_timeout: 'Le traitement a expiré. Renvoyez le fichier plus tard, ou découpez l\'enregistrement.',
      e_no_speech: 'Aucune parole n\'a été détectée dans cet enregistrement.', e_analysis_unavailable: 'Les notes IA sont indisponibles pour le moment. Réessayez plus tard.', notes_failed: 'Les nouvelles notes n\'ont pas été créées : ',
      e_internal: 'Un problème est survenu de notre côté. Réessayez plus tard.', w_analysis_unavailable: 'Les notes IA sont indisponibles ; la transcription est prête.', w_no_speech: 'Aucune parole n\'a été détectée dans cet enregistrement.',
      w_other: 'Remarque : {c}', lang_zh: 'chinois', lang_en: 'anglais',
      lang_ja: 'japonais', lang_ko: 'coréen', lang_fr: 'français',
      lang_es: 'espagnol', lang_de: 'allemand', lang_yue: 'cantonais',
      lang_mixed: 'mixte'
    },
    es: {
      app: 'Glaud',
      back: 'Atrás', empty_title: 'Aún no hay grabaciones', empty_body: 'Envía o reenvía una grabación, un vídeo o un archivo de reunión al bot de Glaud. Aparecerá aquí cuando se procese.',
      st_queued: 'En cola', st_decoding: 'Decodificando', st_transcribing: 'Transcribiendo',
      st_analyzing: 'Analizando', st_done: 'Listo', st_failed: 'Error',
      eta: 'unos {n} min', notes_n: '{n} notas', speakers_n: '{n} hablantes',
      untitled: 'Grabación sin título', open_tg_title: 'Ábrelo desde el bot de Glaud en Telegram', open_tg_hint: 'Abre el bot de Glaud en Telegram y toca el botón de menú o “Abrir en Glaud”.',
      denied_title: 'Aún no tienes acceso', denied_body: 'Lo siento, tu cuenta de Telegram todavía no está en la lista de acceso de Glaud. Ponte en contacto con el administrador.', expired_title: 'Sesión caducada',
      expired_body: 'Cierra esto y vuelve a abrirlo desde el bot de Glaud en Telegram.', net_error: 'Problema de red, inténtalo de nuevo en un momento', retry: 'Reintentar',
      err_generic: 'No ha funcionado, inténtalo de nuevo', err_busy: 'La tarea está ocupada, inténtalo de nuevo en un momento', loading: 'Cargando…',
      not_found: 'No se encontró esta tarea', duration: 'Duración', language: 'Idioma',
      created: 'Creado', speakers: 'Hablantes', tab_notes: 'Notas',
      tab_transcript: 'Transcripción', no_notes: 'Aún no hay notas.', no_notes_warn: 'Aún no hay notas de IA. Puedes generarlas abajo.',
      analyzing_notes: 'Escribiendo notas nuevas, suele tardar uno o dos minutos…', new_notes: 'Notas nuevas', style: 'Estilo',
      ask_label: '¿Qué quieres? (opcional)', ask_ph: 'p. ej. solo lista las tareas pendientes con sus responsables', make_notes: 'Crear notas',
      making: 'Enviado…', notes_started: 'Escribiendo notas', sty_auto: 'Auto',
      sty_summary: 'Resumen', sty_minutes: 'Acta', sty_interview: 'Entrevista',
      sty_class: 'Notas de clase', sty_verbatim: 'Literal', search_ph: 'Buscar en la transcripción',
      matches: '{n} coincidencias', no_matches: 'Sin coincidencias', no_transcript: 'La transcripción aún no está lista.',
      rename: 'Toca para cambiar el nombre', rename_ph: 'Nombre del hablante', save: 'Guardar',
      cancel: 'Cancelar', renamed: 'Nombre cambiado', name_bad: 'Los nombres pueden tener 40 caracteres como máximo',
      export: 'Exportar', exporting: 'Preparando…', export_failed: 'Error al exportar, inténtalo de nuevo',
      del: 'Eliminar esta tarea', del_confirm: '¿Eliminar esta tarea? Se borrarán la grabación, la transcripción y las notas, y no se podrán recuperar.', deleted: 'Eliminada',
      progress_wait: 'En proceso. El bot de Telegram te avisará cuando esté listo.', failed_title: 'Error de procesamiento', e_unsupported_format: 'Este formato de archivo no es compatible. Envía un archivo de audio o vídeo habitual (mp3, m4a, wav, mp4…).',
      e_decode_failed: 'No se pudo decodificar el archivo. Puede estar dañado o no ser audio/vídeo real. Prueba con otro archivo.', e_too_long: 'La grabación es demasiado larga (el límite es de unas 4 horas). Recórtala y vuelve a enviarla.', e_asr_failed: 'Falló el reconocimiento de voz. Vuelve a enviar el archivo en un rato.',
      e_diarization_failed: 'Falló la separación de hablantes. Vuelve a enviar el archivo en un rato.', e_gpu_busy: 'El servidor siguió ocupado y no pudo procesar este archivo. Envíalo de nuevo más tarde.', e_timeout: 'El procesamiento ha superado el tiempo límite. Envíalo de nuevo más tarde o divide la grabación.',
      e_no_speech: 'No se detectó voz en esta grabación.', e_analysis_unavailable: 'Las notas de IA no están disponibles ahora. Inténtalo de nuevo más tarde.', notes_failed: 'No se crearon las notas nuevas: ',
      e_internal: 'Algo salió mal por nuestra parte. Inténtalo de nuevo más tarde.', w_analysis_unavailable: 'Las notas de IA no están disponibles; la transcripción está lista.', w_no_speech: 'No se detectó voz en esta grabación.',
      w_other: 'Aviso: {c}', lang_zh: 'chino', lang_en: 'inglés',
      lang_ja: 'japonés', lang_ko: 'coreano', lang_fr: 'francés',
      lang_es: 'español', lang_de: 'alemán', lang_yue: 'cantonés',
      lang_mixed: 'mixto'
    },
    de: {
      app: 'Glaud',
      back: 'Zurück', empty_title: 'Noch keine Aufnahmen', empty_body: 'Sende oder leite eine Aufnahme, ein Video oder eine Besprechungsdatei an den Glaud-Bot weiter. Sie erscheint hier, sobald sie verarbeitet ist.',
      st_queued: 'In Warteschlange', st_decoding: 'Dekodierung', st_transcribing: 'Transkription',
      st_analyzing: 'Analyse', st_done: 'Fertig', st_failed: 'Fehlgeschlagen',
      eta: 'etwa {n} Min.', notes_n: '{n} Notizen', speakers_n: '{n} Sprecher',
      untitled: 'Unbenannte Aufnahme', open_tg_title: 'Öffne dies über den Glaud-Bot in Telegram', open_tg_hint: 'Öffne den Glaud-Bot in Telegram und tippe auf die Menüschaltfläche oder „In Glaud öffnen“.',
      denied_title: 'Noch kein Zugriff', denied_body: 'Dein Telegram-Konto steht leider noch nicht auf der Zugriffsliste von Glaud. Bitte wende dich an den Administrator.', expired_title: 'Sitzung abgelaufen',
      expired_body: 'Schließe dies und öffne es erneut über den Glaud-Bot in Telegram.', net_error: 'Netzwerkproblem, bitte versuche es gleich noch einmal', retry: 'Erneut versuchen',
      err_generic: 'Das hat nicht geklappt, bitte versuche es erneut', err_busy: 'Der Auftrag ist ausgelastet, bitte versuche es gleich noch einmal', loading: 'Wird geladen…',
      not_found: 'Dieser Auftrag wurde nicht gefunden', duration: 'Dauer', language: 'Sprache',
      created: 'Erstellt', speakers: 'Sprecher', tab_notes: 'Notizen',
      tab_transcript: 'Transkript', no_notes: 'Noch keine Notizen.', no_notes_warn: 'Noch keine KI-Notizen. Du kannst unten welche erstellen.',
      analyzing_notes: 'Neue Notizen werden erstellt, das dauert meist ein bis zwei Minuten…', new_notes: 'Neue Notizen', style: 'Stil',
      ask_label: 'Was möchtest du? (optional)', ask_ph: 'z. B. nur Aufgaben mit Verantwortlichen auflisten', make_notes: 'Notizen erstellen',
      making: 'Gesendet…', notes_started: 'Notizen werden erstellt', sty_auto: 'Auto',
      sty_summary: 'Zusammenfassung', sty_minutes: 'Protokoll', sty_interview: 'Interview',
      sty_class: 'Unterrichtsnotizen', sty_verbatim: 'Wörtlich', search_ph: 'Im Transkript suchen',
      matches: '{n} Treffer', no_matches: 'Keine Treffer', no_transcript: 'Das Transkript ist noch nicht fertig.',
      rename: 'Zum Umbenennen tippen', rename_ph: 'Name des Sprechers', save: 'Speichern',
      cancel: 'Abbrechen', renamed: 'Umbenannt', name_bad: 'Namen dürfen höchstens 40 Zeichen lang sein',
      export: 'Exportieren', exporting: 'Wird vorbereitet…', export_failed: 'Export fehlgeschlagen, bitte versuche es erneut',
      del: 'Diesen Auftrag löschen', del_confirm: 'Diesen Auftrag löschen? Aufnahme, Transkript und Notizen werden entfernt und können nicht wiederhergestellt werden.', deleted: 'Gelöscht',
      progress_wait: 'Wird bearbeitet. Der Telegram-Bot meldet sich, sobald es fertig ist.', failed_title: 'Verarbeitung fehlgeschlagen', e_unsupported_format: 'Dieses Dateiformat wird nicht unterstützt. Bitte sende eine gängige Audio- oder Videodatei (mp3, m4a, wav, mp4 …).',
      e_decode_failed: 'Die Datei konnte nicht dekodiert werden. Sie ist möglicherweise beschädigt oder kein echtes Audio/Video. Bitte versuche eine andere Datei.', e_too_long: 'Die Aufnahme ist zu lang (Limit etwa 4 Stunden). Bitte kürze sie und sende sie erneut.', e_asr_failed: 'Die Spracherkennung ist fehlgeschlagen. Bitte sende die Datei in Kürze erneut.',
      e_diarization_failed: 'Die Sprechertrennung ist fehlgeschlagen. Bitte sende die Datei in Kürze erneut.', e_gpu_busy: 'Der Server war dauerhaft ausgelastet und konnte diese Datei nicht bearbeiten. Bitte sende sie später noch einmal.', e_timeout: 'Die Verarbeitung hat zu lange gedauert. Bitte sende die Datei später erneut oder teile die Aufnahme auf.',
      e_no_speech: 'In dieser Aufnahme wurde keine Sprache erkannt.', e_analysis_unavailable: 'KI-Notizen sind gerade nicht verfügbar. Bitte versuche es später noch einmal.', notes_failed: 'Die neuen Notizen wurden nicht erstellt: ',
      e_internal: 'Auf unserer Seite ist etwas schiefgelaufen. Bitte versuche es später noch einmal.', w_analysis_unavailable: 'KI-Notizen sind nicht verfügbar; das Transkript ist fertig.', w_no_speech: 'In dieser Aufnahme wurde keine Sprache erkannt.',
      w_other: 'Hinweis: {c}', lang_zh: 'Chinesisch', lang_en: 'Englisch',
      lang_ja: 'Japanisch', lang_ko: 'Koreanisch', lang_fr: 'Französisch',
      lang_es: 'Spanisch', lang_de: 'Deutsch', lang_yue: 'Kantonesisch',
      lang_mixed: 'Gemischt'
    }
  };

  // ---------------------------------------------------------------- state
  var S = {
    lang: 'zh', me: null, jobs: null, job: null, jobId: null, route: 'list', nav: 0, timer: null, members: null, storage: null,
    fatal: null, tab: 'notes', noteFile: null, style: 'auto', ask: '', q: '', renaming: null,
    busy: {}, sig: '', noteCount: 0, failedLoad: false
  };

  function t(key, vars) {
    var s = (T[S.lang] && T[S.lang][key]) || T.zh[key] || key;
    if (vars) Object.keys(vars).forEach(function (k) { s = s.replace('{' + k + '}', vars[k]); });
    return s;
  }

  // ---------------------------------------------------------------- helpers
  function $(id) { return document.getElementById(id); }

  function h(tag, props) {
    var e = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
        else if (k === 'value' || k === 'disabled' || k === 'checked') e[k] = v;
        else e.setAttribute(k, v === true ? '' : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) add(e, arguments[i]);
    return e;
  }
  function add(parent, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(parent, k); }); return; }
    parent.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function fmtClock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
    return hh ? hh + ':' + pad(mm) + ':' + pad(ss) : pad(mm) + ':' + pad(ss);
  }
  function fmtDur(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return '';
    sec = Math.round(sec);
    var hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
    return hh ? hh + ':' + pad(mm) + ':' + pad(ss) : mm + ':' + pad(ss);
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var loc = LOCALES[S.lang] || LOCALES.zh;
    var now = new Date();
    var same = d.toDateString() === now.toDateString();
    try {
      return same
        ? d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })
        : d.toLocaleString(loc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }
  function langName(code) {
    if (!code) return '';
    var k = 'lang_' + String(code).toLowerCase();
    return T.zh[k] ? t(k) : String(code).toUpperCase();
  }
  function colorFor(label, list) {
    var i = list.indexOf(label);
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
  }
  function haptic(kind) {
    try {
      var hf = tg && tg.HapticFeedback;
      if (!hf) return;
      if (kind === 'success' || kind === 'error' || kind === 'warning') hf.notificationOccurred(kind);
      else if (kind === 'select') hf.selectionChanged();
      else hf.impactOccurred('light');
    } catch (e) { /* ignore */ }
  }
  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3000);
  }
  // Transcript-only mode (api/me says notes: false): nothing about notes is shown.
  function notesOn() { return !(S.me && S.me.notes === false); }
  function jobName(j) { return (j && j.name) || (j && j.source && j.source.name) || t('untitled'); }
  function errCode(e) {
    if (!e) return null;
    if (typeof e === 'string') return e;
    return e.code || e.error || 'internal';
  }
  function isRunning(j) { return RUNNING.indexOf(j.status) >= 0; }
  function statusLabel(s) { return T.zh['st_' + s] ? t('st_' + s) : String(s || ''); }
  function statusChip(s) {
    var cls = 'chip' + (s === 'done' ? ' s-done' : s === 'failed' ? ' s-failed' : RUNNING.indexOf(s) >= 0 ? ' s-run' : '');
    return h('span', { class: cls, text: statusLabel(s) });
  }
  function stepBar(status) {
    var idx = RUNNING.indexOf(status);
    var bars = RUNNING.map(function (_, i) { return h('i', { class: i < idx ? 'on' : i === idx ? 'cur' : '' }); });
    return h('div', { class: 'steps', role: 'progressbar', 'aria-label': statusLabel(status), 'aria-valuemin': 0, 'aria-valuemax': RUNNING.length, 'aria-valuenow': idx + 1 }, bars);
  }

  // ---------------------------------------------------------------- API
  function api(method, path, body) {
    var headers = { 'X-Telegram-Init-Data': initData, 'X-Glaud-Request': '1' };
    var opts = { method: method, headers: headers, cache: 'no-store' };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (!res.ok) {
          var err = new Error((data && data.error) || ('http-' + res.status));
          err.status = res.status; err.code = data && data.error;
          if (res.status === 401) setFatal(inTelegram ? 'expired' : 'open');
          else if (res.status === 403) setFatal('denied');
          throw err;
        }
        return data;
      });
    });
  }
  function setFatal(kind) {
    S.fatal = kind;
    clearTimeout(S.timer);
    render();
  }

  // ---------------------------------------------------------------- markdown (DOM based, safe)
  var INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\s][^*\n]*?\*)/;
  function inline(parent, text) {
    var rest = String(text);
    while (rest) {
      var m = INLINE_RE.exec(rest);
      if (!m) { parent.appendChild(document.createTextNode(rest)); break; }
      if (m.index > 0) parent.appendChild(document.createTextNode(rest.slice(0, m.index)));
      var tok = m[0];
      if (m[1]) parent.appendChild(h('code', { text: tok.slice(1, -1) }));
      else if (m[2]) { var s = h('strong'); inline(s, tok.slice(2, -2)); parent.appendChild(s); }
      else { var em = h('em'); inline(em, tok.slice(1, -1)); parent.appendChild(em); }
      rest = rest.slice(m.index + tok.length);
    }
  }
  function renderMarkdown(src) {
    var root = h('div', { class: 'md' });
    var lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    var i = 0, para = [], list = null, listType = null;
    function flushPara() {
      if (!para.length) return;
      var p = h('p');
      para.forEach(function (ln, k) { if (k) p.appendChild(document.createElement('br')); inline(p, ln); });
      root.appendChild(p); para = [];
    }
    function flushList() { list = null; listType = null; }
    while (i < lines.length) {
      var line = lines[i], m;
      if (/^\s*```/.test(line)) {
        flushPara(); flushList();
        var code = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i++; }
        root.appendChild(h('pre', null, h('code', { text: code.join('\n') })));
        i++; continue;
      }
      if (!line.trim()) { flushPara(); flushList(); i++; continue; }
      if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
        flushPara(); flushList();
        var hd = h('h' + Math.min(6, m[1].length + 2)); inline(hd, m[2]); root.appendChild(hd);
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flushPara(); flushList(); root.appendChild(h('hr'));
      } else if ((m = /^(\s*)[-*+•]\s+(.*)$/.exec(line)) || (m = /^(\s*)\d+[.)、]\s+(.*)$/.exec(line))) {
        flushPara();
        var type = /^\s*\d/.test(line) ? 'ol' : 'ul';
        if (!list || listType !== type) { list = h(type); listType = type; root.appendChild(list); }
        var li = h('li', { class: m[1].length >= 2 ? 'sub' : '' }); inline(li, m[2]); list.appendChild(li);
      } else if ((m = /^>\s?(.*)$/.exec(line))) {
        flushPara(); flushList();
        var bq = h('blockquote'); inline(bq, m[1]); root.appendChild(bq);
      } else {
        flushList(); para.push(line.trim());
      }
      i++;
    }
    flushPara();
    return root;
  }

  // ---------------------------------------------------------------- views
  function skeleton(kind) {
    var wrap = h('div', { 'aria-busy': 'true', 'aria-label': t('loading') });
    if (kind === 'detail') {
      wrap.appendChild(h('div', { class: 'skel s' }));
      wrap.appendChild(h('div', { class: 'skel s', style: 'width:35%' }));
    }
    for (var i = 0; i < 3; i++) wrap.appendChild(h('div', { class: 'skel' }));
    return wrap;
  }

  function fatalView() {
    var k = S.fatal;
    if (k === 'open') {
      return browserSignIn();
    }
    if (k === 'denied') {
      return h('div', { class: 'screen' }, h('div', { class: 'big', 'aria-hidden': 'true', text: '🔒' }),
        h('h2', { text: t('denied_title') }), h('p', { class: 'hint', text: t('denied_body') }));
    }
    if (k === 'expired') {
      return h('div', { class: 'screen' }, h('div', { class: 'big', 'aria-hidden': 'true', text: '⏱' }),
        h('h2', { text: t('expired_title') }), h('p', { class: 'hint', text: t('expired_body') }));
    }
    return h('div', { class: 'screen' }, h('p', { text: t('net_error') }),
      h('button', { class: 'btn', type: 'button', text: t('retry'), onclick: function () { S.fatal = null; route(); } }));
  }

  function listView() {
    if (S.failedLoad && !S.jobs) {
      return h('div', { class: 'screen' }, h('p', { text: t('net_error') }),
        h('button', { class: 'btn', type: 'button', text: t('retry'), onclick: function () { route(); } }));
    }
    if (!S.jobs) return skeleton('list');
    var root = h('div');
    if (!inTelegram) root.appendChild(uploadPanel());
    if (!S.jobs.length) {
      root.appendChild(h('div', { class: 'empty' },
        h('h2', { text: t('empty_title') }), h('p', { text: inTelegram ? t('empty_body') : b('Upload a recording here, or send one to the Glaud bot. Your recordings appear in both places.', '在这里上传录音，或发给 Glaud 机器人。你的录音会在两边显示。') })));
    } else S.jobs.map(jobCard).forEach(function (card) { root.appendChild(card); });
    return root;
  }

  function jobCard(j) {
    var running = isRunning(j);
    var meta = [];
    if (j.duration_s !== null && j.duration_s !== undefined) meta.push(h('span', { text: fmtDur(j.duration_s) }));
    meta.push(h('span', { text: fmtDate(j.created_at) }));
    if (j.status === 'done' && j.speakers) meta.push(h('span', { text: t('speakers_n', { n: j.speakers }) }));
    if (notesOn() && j.status === 'done' && j.notes_count) meta.push(h('span', { text: t('notes_n', { n: j.notes_count }) }));
    if (running && j.eta_minutes) meta.push(h('span', { text: t('eta', { n: j.eta_minutes }) }));
    var label = jobName(j) + ', ' + statusLabel(j.status);
    return h('a', {
      class: 'card job-card', href: '#/job/' + encodeURIComponent(j.job_id), 'aria-label': label,
      onclick: function () { haptic('select'); }
    },
      h('div', { class: 'row between' }, h('div', { class: 'name grow', text: jobName(j) }), statusChip(j.status)),
      h('div', { class: 'meta' }, meta),
      running ? stepBar(j.status) : null,
      j.status === 'failed' && j.error ? h('div', { class: 'hint', style: 'margin-top:6px', text: errText(j.error) }) : null);
  }

  function errText(e) {
    var c = String(errCode(e) || 'internal').replace(/-/g, '_');
    return T.zh['e_' + c] ? t('e_' + c) : t('e_internal');
  }

  function speakerLabels(job) {
    var seen = [];
    (job.utterances || []).forEach(function (u) { if (u.speaker && seen.indexOf(u.speaker) < 0) seen.push(u.speaker); });
    Object.keys(job.speaker_names || {}).forEach(function (k) { if (seen.indexOf(k) < 0) seen.push(k); });
    return seen;
  }
  function displayName(job, raw) {
    return (job.speaker_names && job.speaker_names[raw]) || raw;
  }
  function uttName(job, u) { return u.display || displayName(job, u.speaker) || ''; }

  function detailView() {
    var job = S.job;
    if (S.failedLoad && !job) {
      return h('div', { class: 'screen' }, h('p', { text: S.notFound ? t('not_found') : t('net_error') }),
        h('button', { class: 'btn', type: 'button', text: S.notFound ? t('back') : t('retry'), onclick: function () { if (S.notFound) location.hash = '#/'; else route(); } }));
    }
    if (!job) return skeleton('detail');
    var labels = speakerLabels(job);
    var root = h('div');

    // header
    var meta = [];
    if (job.duration_s !== null && job.duration_s !== undefined) meta.push(h('span', { text: t('duration') + ' ' + fmtDur(job.duration_s) }));
    if (job.language) meta.push(h('span', { text: t('language') + ' ' + langName(job.language) }));
    if (job.speakers) meta.push(h('span', { text: t('speakers_n', { n: job.speakers }) }));
    meta.push(h('span', { text: fmtDate(job.created_at) }));
    var head = h('div', { class: 'card' },
      h('div', { class: 'detail-title', text: jobName(job) }),
      h('div', { class: 'row' }, statusChip(job.status), h('div', { class: 'meta grow', style: 'margin-top:0' }, meta)));
    if (labels.length) head.appendChild(speakerRow(job, labels));
    if (!inTelegram && job.expires_at) head.appendChild(h('p', { class: 'hint', text: b('Transcript is kept until ', '逐字稿保留至 ') + fmtDate(job.expires_at) }));
    root.appendChild(head);

    if (isRunning(job)) {
      root.appendChild(h('div', { class: 'card' }, stepBar(job.status),
        h('p', { class: 'hint', style: 'margin:8px 0 0', text: (inTelegram ? t('progress_wait') : b('Your recording is being processed. This page updates automatically.', '录音正在处理中，此页面会自动更新。')) + (job.eta_minutes ? ' ' + t('eta', { n: job.eta_minutes }) : '') })));
    }
    if (job.status === 'failed') {
      root.appendChild(h('div', { class: 'notice err', role: 'alert' },
        h('strong', { text: t('failed_title') }), h('div', { text: errText(job.error) })));
    }
    (job.warnings || []).forEach(function (w) {
      var c = String(errCode(w) || '').replace(/-/g, '_');
      if (!notesOn() && c === 'analysis_unavailable') return;
      root.appendChild(h('div', { class: 'notice warn' }, T.zh['w_' + c] ? t('w_' + c) : t('w_other', { c: errCode(w) })));
    });

    if (job.status === 'done') {
      if (notesOn()) {
        root.appendChild(h('div', { class: 'tabs', role: 'tablist' },
          tabBtn('notes', t('tab_notes')), tabBtn('transcript', t('tab_transcript'))));
      }
      root.appendChild(S.tab === 'transcript' || !notesOn() ? transcriptView(job, labels) : notesView(job));
      root.appendChild(exportCard(job));
    }
    root.appendChild(h('div', { class: 'card' },
      h('button', { class: 'btn danger', type: 'button', text: t('del'), disabled: !!S.busy.del, onclick: function () { doDelete(job); } })));
    return root;
  }

  function tabBtn(id, label) {
    return h('button', {
      type: 'button', role: 'tab', 'aria-selected': S.tab === id ? 'true' : 'false', text: label,
      onclick: function () { if (S.tab !== id) { S.tab = id; haptic('select'); render(true); } }
    });
  }

  function speakerRow(job, labels) {
    var row = h('div', { class: 'spk-row' });
    labels.forEach(function (raw) {
      if (S.renaming === raw) {
        var input = h('input', { type: 'text', maxlength: 40, value: displayName(job, raw), 'aria-label': t('rename_ph'), placeholder: t('rename_ph') });
        input.setAttribute('list', 'saved-speaker-names');
        var savedNames = ((S.me || {}).preferences || {}).speaker_names || [];
        var commit = function () { doRename(job, raw, input.value); };
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
          else if (ev.key === 'Escape') { S.renaming = null; render(true); }
        });
        row.appendChild(h('div', { class: 'spk-edit' }, h('span', { class: 'dot', style: 'background:' + colorFor(raw, labels) }), input,
          h('button', { class: 'btn small', type: 'button', text: t('save'), disabled: !!S.busy.rename, onclick: commit }),
          h('button', { class: 'btn ghost small', type: 'button', text: t('cancel'), onclick: function () { S.renaming = null; render(true); } })));
        row.appendChild(h('datalist', { id: 'saved-speaker-names' }, savedNames.map(function (name) { return h('option', { value: name }); })));
        setTimeout(function () { try { input.focus(); input.select(); } catch (e) { /* ignore */ } }, 0);
      } else {
        row.appendChild(h('button', {
          class: 'spk', type: 'button', title: t('rename'), 'aria-label': t('rename') + ': ' + displayName(job, raw),
          onclick: function () { S.renaming = raw; haptic('select'); render(true); }
        }, h('span', { class: 'dot', style: 'background:' + colorFor(raw, labels) }), displayName(job, raw), ' ✎'));
      }
    });
    return row;
  }

  function notesView(job) {
    var wrap = h('div');
    var notes = job.notes || [];
    if (job.analyzing_notes) {
      wrap.appendChild(h('div', { class: 'notice wait', role: 'status' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), h('span', { text: t('analyzing_notes') })));
    } else if (job.notes_error) {
      // The last re-analysis failed and made no note; the server clears this when a new one is queued.
      wrap.appendChild(h('div', { class: 'notice err', role: 'alert' }, t('notes_failed') + errText(job.notes_error)));
    }
    var card = h('div', { class: 'card' });
    if (!notes.length) {
      card.appendChild(h('p', { class: 'hint', style: 'margin:0', text: (job.warnings || []).length ? t('no_notes_warn') : t('no_notes') }));
    } else {
      var cur = notes.filter(function (n) { return n.file === S.noteFile; })[0] || notes[notes.length - 1];
      if (notes.length > 1) {
        card.appendChild(h('div', { class: 'subtabs', role: 'tablist' }, notes.map(function (n) {
          return h('button', {
            type: 'button', role: 'tab', 'aria-selected': n === cur ? 'true' : 'false',
            onclick: function () { S.noteFile = n.file; haptic('select'); render(true); }
          }, styleLabel(n.style), h('small', { text: fmtDate(n.created_at) }));
        })));
      } else {
        card.appendChild(h('div', { class: 'hint', style: 'margin-bottom:6px', text: styleLabel(cur.style) + ' · ' + fmtDate(cur.created_at) }));
      }
      if (cur.ask) card.appendChild(h('div', { class: 'hint', style: 'margin-bottom:6px', text: '“' + cur.ask + '”' }));
      card.appendChild(renderMarkdown(cur.markdown));
    }
    wrap.appendChild(card);
    wrap.appendChild(newNotesCard(job));
    return wrap;
  }
  function styleLabel(s) { return T.zh['sty_' + s] ? t('sty_' + s) : String(s || ''); }

  function newNotesCard(job) {
    var waiting = !!job.analyzing_notes || !!S.busy.notes;
    var ta = h('textarea', { rows: 2, maxlength: 600, placeholder: t('ask_ph'), 'aria-label': t('ask_label'), value: S.ask });
    ta.addEventListener('input', function () { S.ask = ta.value; });
    var btns = h('div', { class: 'styles', role: 'group', 'aria-label': t('style') }, STYLES.map(function (s) {
      return h('button', {
        type: 'button', 'aria-pressed': S.style === s ? 'true' : 'false', text: styleLabel(s),
        onclick: function () { S.style = s; haptic('select'); render(true); }
      });
    }));
    return h('div', { class: 'card' }, h('h2', { class: 'sec', text: t('new_notes') }),
      btns, h('label', { class: 'hint', for: 'ask' }, t('ask_label')),
      (ta.id = 'ask', ta),
      h('div', { class: 'btns', style: 'margin-top:10px' },
        h('button', { class: 'btn', type: 'button', disabled: waiting, text: S.busy.notes ? t('making') : t('make_notes'), onclick: function () { doNotes(job); } })));
  }

  function transcriptView(job, labels) {
    var utts = job.utterances || [];
    var wrap = h('div');
    if (!utts.length) {
      if ((job.warnings || []).indexOf('no-speech') >= 0) return wrap;   // the warning above already says it
      wrap.appendChild(h('div', { class: 'card' }, h('p', { class: 'hint', style: 'margin:0', text: t('no_transcript') })));
      return wrap;
    }
    var search = h('input', { type: 'search', placeholder: t('search_ph'), 'aria-label': t('search_ph'), value: S.q });
    var count = h('div', { class: 'hint', style: 'margin:6px 2px 0' });
    var list = h('div');
    function fill() {
      list.replaceChildren();
      var q = S.q.trim().toLowerCase();
      if (!q) {
        count.textContent = '';
        var prev = null, block = null;
        utts.forEach(function (u) {
          var key = u.speaker || '';
          if (key !== prev || !block) {
            block = h('div', { class: 'utt' },
              h('div', { class: 'who', style: 'color:' + colorFor(u.speaker, labels) },
                h('span', { class: 'ts', text: '[' + fmtClock(u.start) + ']' }), uttName(job, u)));
            list.appendChild(block); prev = key;
          }
          block.appendChild(h('p', { text: u.text }));
        });
        return;
      }
      var n = 0;
      utts.forEach(function (u) {
        var name = uttName(job, u);
        if ((u.text || '').toLowerCase().indexOf(q) < 0 && name.toLowerCase().indexOf(q) < 0) return;
        n++;
        var p = h('p'); highlight(p, u.text || '', q);
        list.appendChild(h('div', { class: 'utt' },
          h('div', { class: 'who', style: 'color:' + colorFor(u.speaker, labels) }, h('span', { class: 'ts', text: '[' + fmtClock(u.start) + ']' }), name), p));
      });
      count.textContent = n ? t('matches', { n: n }) : t('no_matches');
    }
    search.addEventListener('input', function () { S.q = search.value; fill(); });
    fill();
    wrap.appendChild(h('div', { class: 'card' }, search, count, list));
    return wrap;
  }
  function highlight(parent, text, q) {
    var lower = text.toLowerCase(), pos = 0, idx;
    while ((idx = lower.indexOf(q, pos)) >= 0) {
      if (idx > pos) parent.appendChild(document.createTextNode(text.slice(pos, idx)));
      parent.appendChild(h('mark', { text: text.slice(idx, idx + q.length) }));
      pos = idx + q.length;
    }
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  }

  function exportCard(job) {
    var preferred = ((S.me || {}).preferences || {}).export_format || 'txt';
    var choices = EXPORTS.slice().sort(function (a, b) { return (b[0] === preferred ? 1 : 0) - (a[0] === preferred ? 1 : 0); });
    return h('div', { class: 'card' }, h('h2', { class: 'sec', text: t('export') }),
      h('div', { class: 'btns' }, choices.map(function (e) {
        var busy = S.busy['x' + e[0]];
        return h('button', {
          class: 'btn ghost', type: 'button', disabled: !!S.busy.exporting, 'aria-label': t('export') + ' ' + e[1],
          text: busy ? t('exporting') : e[1], onclick: function () { doExport(job, e[0], e[2]); }
        });
      })));
  }

  // ---------------------------------------------------------------- actions
  function jobPath(id, suffix) { return 'api/jobs/' + encodeURIComponent(id) + (suffix || ''); }
  function apiErr(e, fallbackKey) {
    if (e && (e.status === 401 || e.status === 403)) return;
    if (e && e.status === 409) toast(t('err_busy'));
    else if (e && e.name === 'TypeError') toast(t('net_error'));
    else toast(t(fallbackKey || 'err_generic'));
  }

  function doRename(job, raw, value) {
    var name = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!name || name === displayName(job, raw)) { S.renaming = null; render(true); return; }
    if (name.length > 40) { toast(t('name_bad')); return; }
    var names = {}; names[raw] = name;
    S.busy.rename = true; render(true);
    api('POST', jobPath(job.job_id, '/speakers'), { names: names }).then(function () {
      S.busy.rename = false; S.renaming = null;
      if (S.job && S.job.job_id === job.job_id) {
        S.job.speaker_names = Object.assign({}, S.job.speaker_names || {}, names);
        (S.job.utterances || []).forEach(function (u) { if (u.speaker === raw) u.display = name; });
      }
      if (S.me && S.me.preferences) S.me.preferences.speaker_names = [name].concat(S.me.preferences.speaker_names || []).filter(function (n, i, all) { return all.indexOf(n) === i; }).slice(0, 30);
      haptic('success'); toast(t('renamed')); render(true);
    }).catch(function (e) { S.busy.rename = false; haptic('error'); apiErr(e); render(true); });
  }

  function doNotes(job) {
    S.busy.notes = true; render(true);
    var body = { style: S.style };
    if (S.ask.trim()) body.ask = S.ask.trim();
    api('POST', jobPath(job.job_id, '/notes'), body).then(function () {
      S.busy.notes = false; S.ask = '';
      if (S.job && S.job.job_id === job.job_id) { S.job.analyzing_notes = true; S.job.notes_error = null; }
      haptic('success'); toast(t('notes_started')); render(true); schedulePoll();
    }).catch(function (e) { S.busy.notes = false; haptic('error'); apiErr(e); render(true); });
  }

  function doExport(job, fmt, ext) {
    if (!inTelegram) {
      S.busy.exporting = true; S.busy['x' + fmt] = true; render(true);
      fetch(jobPath(job.job_id, '/export') + '?format=' + encodeURIComponent(fmt), { cache: 'no-store' }).then(function (response) {
        if (!response.ok) {
          if (response.status === 401) setFatal('open');
          throw new Error('export-failed');
        }
        return response.blob();
      }).then(function (blob) {
        rememberExport(fmt);
        var url = URL.createObjectURL(blob), link = document.createElement('a');
        link.href = url; link.download = jobName(job).replace(/[\\/:*?"<>|]+/g, '_') + '.' + ext;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      }).catch(function () { toast(t('export_failed')); }).finally(function () {
        S.busy.exporting = false; S.busy['x' + fmt] = false; render(true);
      });
      return;
    }
    S.busy.exporting = true; S.busy['x' + fmt] = true; render(true);
    api('POST', jobPath(job.job_id, '/export-link'), { format: fmt }).then(function (r) {
      rememberExport(fmt);
      var url = new URL(r.url, location.href).href;           // relative "dl/<token>" resolves under /glaud/
      var fileName = r.file_name || ((jobName(job).replace(/[\\/:*?"<>|]+/g, '_')) + '.' + ext);
      haptic('success');
      if (tg && typeof tg.downloadFile === 'function' && (!tg.isVersionAtLeast || tg.isVersionAtLeast('8.0'))) {
        tg.downloadFile({ url: url, file_name: fileName });
      } else if (tg && typeof tg.openLink === 'function') {
        tg.openLink(url);
      } else {
        location.href = url;
      }
    }).catch(function (e) { haptic('error'); if (!e || (e.status !== 401 && e.status !== 403)) toast(t('export_failed')); })
      .then(function () { S.busy.exporting = false; S.busy['x' + fmt] = false; render(true); });
  }

  function doDelete(job) {
    var go = function () {
      S.busy.del = true; render(true);
      api('DELETE', jobPath(job.job_id)).then(function () {
        haptic('success'); toast(t('deleted')); S.jobs = null; S.busy.del = false; location.hash = '#/';
      }).catch(function (e) { S.busy.del = false; haptic('error'); apiErr(e); render(true); });
    };
    if (inTelegram && tg && typeof tg.showConfirm === 'function') tg.showConfirm(t('del_confirm'), function (ok) { if (ok) go(); });
    else if (window.confirm(t('del_confirm'))) go();
  }

  // ---------------------------------------------------------------- render + routing
  function render(keepScroll) {
    var y = window.scrollY;
    var app = $('app');
    app.replaceChildren();
    document.documentElement.lang = S.lang;
    $('lang').value = S.lang;
    $('lang').setAttribute('aria-label', t('language'));
    $('lang').setAttribute('title', t('language'));
    $('back').setAttribute('aria-label', t('back'));
    $('back').hidden = inTelegram || S.route === 'list' || !!S.fatal;
    document.title = 'Glaud';
    var view = S.fatal ? fatalView() : (S.route === 'job' ? detailView() : S.route === 'members' ? membersView() : listView());
    app.appendChild(view);
    var logout = $('signout');
    logout.hidden = inTelegram || !S.me || !!S.fatal;
    logout.textContent = b('Sign out', '退出登录');
    $('members').hidden = inTelegram || !S.me || !S.me.admin || !!S.fatal;
    $('members').textContent = b('Members', '成员');
    if (keepScroll) window.scrollTo(0, y);
    syncBackButton();
  }

  var backBound = false;
  function syncBackButton() {
    if (!inTelegram || !tg.BackButton || (tg.isVersionAtLeast && !tg.isVersionAtLeast('6.1'))) return;
    try {
      if (!backBound) { tg.BackButton.onClick(function () { haptic('select'); location.hash = '#/'; }); backBound = true; }
      if (S.route === 'job' && !S.fatal) tg.BackButton.show(); else tg.BackButton.hide();
    } catch (e) { /* ignore */ }
  }

  function parseRoute() {
    if (location.hash === '#/members' && S.me && S.me.admin) return { name: 'members' };
    var m = /^#\/job\/([^/?]+)/.exec(location.hash || '');
    return m ? { name: 'job', id: decodeURIComponent(m[1]) } : { name: 'list' };
  }

  function route() {
    clearTimeout(S.timer);
    var r = parseRoute();
    S.nav++;
    S.failedLoad = false; S.notFound = false;
    if (r.name === 'members') {
      S.route = 'members'; S.job = null; S.jobId = null; S.members = null; render();
      api('GET', 'api/members').then(function (members) { S.members = members; render(); }).catch(function () { toast(t('net_error')); });
    } else if (r.name === 'job') {
      if (S.jobId !== r.id) {
        S.job = null; S.jobId = r.id; S.tab = 'notes'; S.noteFile = null; S.q = ''; S.renaming = null;
        S.style = 'auto'; S.ask = ''; S.sig = ''; S.noteCount = 0;
      }
      S.route = 'job';
      render();
      loadJob(true);
    } else {
      S.route = 'list'; S.jobId = null; S.job = null;
      render();
      loadList(true);
    }
  }

  function userIsEditing() {
    var a = document.activeElement;
    return a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type === 'text'));
  }

  function loadList(first) {
    var nav = S.nav;
    return api('GET', 'api/jobs').then(function (d) {
      if (nav !== S.nav) return;
      S.jobs = (d && d.jobs) || [];
      var sig = JSON.stringify(S.jobs);
      if (first || sig !== S.sig) { S.sig = sig; render(!first); }
      if (first && !inTelegram) api('GET', 'api/storage').then(function (storage) { S.storage = storage; var summary = $('storage-summary'); if (summary) summary.textContent = storageSummary(); }).catch(function () {});
      schedulePoll();
    }).catch(function () {
      if (nav !== S.nav || S.fatal) return;
      if (!S.jobs) { S.failedLoad = true; render(); }
      schedulePoll();
    });
  }

  function loadJob(first) {
    var nav = S.nav, id = S.jobId;
    return api('GET', jobPath(id)).then(function (j) {
      if (nav !== S.nav) return;
      var sig = JSON.stringify(j);
      var notes = j.notes || [];
      if (notes.length > S.noteCount && S.noteCount > 0) S.noteFile = notes[notes.length - 1].file;
      S.noteCount = notes.length;
      S.job = j;
      if (first || (sig !== S.sig && !userIsEditing())) { S.sig = sig; render(!first); }
      schedulePoll();
    }).catch(function (e) {
      if (nav !== S.nav || S.fatal) return;
      if (!S.job) { S.failedLoad = true; S.notFound = e && e.status === 404; render(); }
      schedulePoll();
    });
  }

  function schedulePoll() {
    clearTimeout(S.timer);
    if (S.fatal) return;
    var need = false;
    if (S.route === 'list') need = !!(S.jobs && S.jobs.some(isRunning));
    else if (S.job) need = isRunning(S.job) || (notesOn() && !!S.job.analyzing_notes);
    if (!need) return;
    var nav = S.nav;
    S.timer = setTimeout(function () {
      if (nav !== S.nav) return;
      if (document.hidden) { schedulePoll(); return; }
      if (S.route === 'list') loadList(false); else loadJob(false);
    }, 5000);
  }

  // ---------------------------------------------------------------- boot
  function telegramSignIn() {
    var root = h('section', { class: 'signin' },
      h('h2', { text: b('Your recordings, in words.', '把录音变成文字。') }),
      h('p', { text: b('Transcribe audio and video, follow each speaker, and save the transcript. Sign in with the Telegram account you use for Glaud.', '转写音频和视频，区分说话人，保存逐字稿。使用你在 Glaud 中的 Telegram 账号登录。') }),
      h('p', { class: 'hint', text: b('Glaud currently uses an access list. Only you can see your recordings.', 'Glaud 目前按使用名单开放。只有你能查看自己的录音。') }));
    root.appendChild(h('p', { class: 'hint', text: b('Signing in uses a secure cookie for up to seven days. Sign out on shared computers.', '登录将使用有效期最长七天的安全 Cookie。在共用电脑上请退出登录。') }));
    if (!loginAttempt) {
      root.appendChild(h('button', { class: 'btn', type: 'button', text: b('Sign in with Telegram', '使用 Telegram 登录'), onclick: startSignIn }));
    } else if (loginAttempt.loading) {
      root.appendChild(h('p', { role: 'status', text: t('loading') }));
    } else if (loginAttempt.error) {
      root.appendChild(h('p', { role: 'alert', text: loginAttempt.error }));
      root.appendChild(h('button', { class: 'btn', type: 'button', text: t('retry'), onclick: startSignIn }));
    } else {
      root.appendChild(h('p', { text: b('Open Telegram, check this code, then tap Approve sign-in. Return here afterwards.', '打开 Telegram，核对以下验证码，点击“批准登录”，然后回到此页面。') }));
      root.appendChild(h('output', { class: 'login-code', text: loginAttempt.code, 'aria-label': b('Sign-in code', '登录验证码') }));
      root.appendChild(h('a', { class: 'btn', href: loginAttempt.url, target: '_blank', rel: 'noopener noreferrer', text: b('Open Telegram', '打开 Telegram') }));
      root.appendChild(h('p', { class: 'hint', role: 'status', text: b('Waiting for approval. This code expires in 10 minutes.', '等待批准。验证码有效期为 10 分钟。') }));
      root.appendChild(h('button', { class: 'btn ghost', type: 'button', text: b('Start again', '重新开始'), onclick: startSignIn }));
    }
    return root;
  }

  function browserSignIn() {
    if (accessRequest.open) return requestAccessView();
    var root = h('section', { class: 'signin' }, h('h2', { text: b('Private Glaud', 'Glaud 私人转写') }),
      h('p', { text: b('For invited members. Sign in with your email to upload a recording. Telegram is optional.', '仅向受邀成员开放。使用邮箱验证码登录即可上传录音，无需 Telegram。') }));
    var form = h('form');
    var email = h('input', { id: 'login-email', type: 'email', required: true, autocomplete: 'email', maxlength: 254,
      value: emailLogin.email, disabled: emailLogin.waiting, placeholder: 'name@example.com' });
    email.addEventListener('input', function () { emailLogin.email = email.value; });
    form.appendChild(h('label', { for: 'login-email', text: b('Invited email address', '受邀邮箱') })); form.appendChild(email);
    var code;
    if (emailLogin.sent) {
      form.appendChild(h('p', { class: 'hint', text: b('If this address is invited, a code is on its way. Check your spam folder too. It expires in 10 minutes.', '若此邮箱已受邀，验证码将发送到你的邮箱。请同时查看垃圾邮件，有效期为 10 分钟。') }));
      code = h('input', { id: 'login-code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 8, pattern: '[0-9]{8}', required: true, disabled: emailLogin.waiting });
      form.appendChild(h('label', { for: 'login-code', text: b('Eight-digit email code', '8 位邮箱验证码') })); form.appendChild(code);
    }
    form.appendChild(h('button', { class: 'btn', type: 'submit', disabled: emailLogin.waiting,
      text: emailLogin.waiting ? t('loading') : emailLogin.sent ? b('Sign in', '登录') : b('Send sign-in code', '发送验证码') }));
    if (emailLogin.sent) form.appendChild(h('button', { class: 'btn ghost', type: 'button', text: b('Request a new code', '重新申请验证码'), disabled: emailLogin.waiting,
      onclick: function () { emailLogin.sent = false; emailLogin.error = ''; render(); } }));
    if (emailLogin.error) form.appendChild(h('p', { role: 'alert', text: emailLogin.error }));
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var consent = shellConsent(); if (consent && !await consent.ask('glaud')) return;
      var action = emailLogin.sent ? 'verify' : 'start', payload = { email: email.value.trim() };
      if (code) payload.code = code.value.trim();
      emailLogin.email = payload.email; emailLogin.waiting = true; emailLogin.error = ''; render();
      api('POST', 'api/auth/email/' + action, payload).then(function () {
        emailLogin.waiting = false;
        if (action === 'start') { emailLogin.sent = true; render(); setTimeout(function () { var field = $('login-code'); if (field) field.focus(); }, 0); }
        else { emailLogin = { email: '', sent: false, waiting: false, error: '' }; S.fatal = null;
          api('GET', 'api/me').then(function (me) { acceptMe(me); route(); }).catch(function () { setFatal('open'); }); }
      }).catch(function (error) {
        emailLogin.waiting = false;
        emailLogin.error = error.status === 401 ? b('The code is wrong or expired. Try again or request a new code.', '验证码错误或已过期。请重试或重新申请。') :
          b('Email sign-in is unavailable just now. Please try again shortly.', '邮箱登录暂时不可用，请稍后重试。'); render();
      });
    });
    root.appendChild(form);
    root.appendChild(h('button', { class: 'btn ghost', type: 'button', text: b('Request access', '申请使用'), onclick: function () {
      accessRequest.open = true; render();
    } }));
    root.appendChild(h('p', { class: 'hint', text: b('Sign-in uses a secure cookie for up to seven days. Only you can see your recordings.', '登录使用最长七天有效的安全 Cookie，只有你能查看自己的录音。') }));
    var legacy = h('details', { class: 'telegram-alternative', open: !!loginAttempt }, h('summary', { text: b('Existing Telegram members', '已有的 Telegram 成员') }));
    legacy.appendChild(telegramSignIn()); root.appendChild(legacy);
    return root;
  }

  function acceptMe(me) {
    S.me = me;
    var language = me && me.preferences && me.preferences.language;
    if (LANGS.indexOf(language) >= 0) S.lang = language;
  }

  function requestAccessView() {
    var request = accessRequest;
    var root = h('section', { class: 'signin' }, h('h2', { text: b('Request Glaud access', '申请使用 Glaud') }),
      h('p', { text: b('Verify your email, then wait for the owner to approve your request. Approval gives access to Glaud only.', '验证邮箱后，请等待管理员审核。通过申请仅获得 Glaud 使用权限。') }));
    if (request.status) {
      root.appendChild(h('p', { role: 'status', text: request.status === 'pending'
        ? b('Your request is waiting for approval. If approved, you will receive an email with the sign-in link.', '申请已提交，正在等待审核。通过后将收到包含登录链接的邮件。')
        : request.status === 'approved' ? b('This email already has access. Return to sign-in.', '此邮箱已有使用权限，请返回登录。')
        : b('This request was not approved.', '此申请未通过审核。') }));
    } else {
      var form = h('form');
      [['name', b('Your name', '姓名'), 'text', 60], ['email', b('Your email', '邮箱'), 'email', 254], ['reason', b('What would you use Glaud for? (optional)', '使用 Glaud 的用途（选填）'), 'text', 600]].forEach(function (field) {
        var input = h('input', { id: 'request-' + field[0], type: field[2], maxlength: field[3], required: field[0] !== 'reason', value: request[field[0]], disabled: request.waiting });
        input.addEventListener('input', function () { request[field[0]] = input.value; });
        form.appendChild(h('label', { for: 'request-' + field[0], text: field[1] })); form.appendChild(input);
      });
      var code;
      if (request.sent) {
        form.appendChild(h('p', { text: b('Enter the eight-digit code sent to your email. It verifies this request and does not sign you in.', '请输入邮件中的 8 位验证码。此验证码用于确认申请，不会直接登录。') }));
        code = h('input', { id: 'request-code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{8}', maxlength: 8, required: true, disabled: request.waiting });
        form.appendChild(h('label', { for: 'request-code', text: b('Request verification code', '申请验证码') })); form.appendChild(code);
      }
      form.appendChild(h('button', { class: 'btn', type: 'submit', disabled: request.waiting, text: request.waiting ? t('loading') : request.sent ? b('Submit request', '提交申请') : b('Verify email', '验证邮箱') }));
      if (request.sent) form.appendChild(h('button', { class: 'btn ghost', type: 'button', disabled: request.waiting, text: b('Request a new code', '重新申请验证码'), onclick: function () { request.sent = false; request.error = ''; render(); } }));
      if (request.error) form.appendChild(h('p', { role: 'alert', text: request.error }));
      form.addEventListener('submit', async function (event) {
        event.preventDefault(); var consent = shellConsent(); if (consent && !await consent.ask('glaud')) return;
        var action = request.sent ? 'verify' : 'start', payload = { email: request.email.trim(), name: request.name.trim(), reason: request.reason.trim() };
        if (code) payload.code = code.value.trim();
        request.waiting = true; request.error = ''; render();
        api('POST', 'api/access/request/' + action, payload).then(function (result) {
          request.waiting = false;
          if (action === 'start') request.sent = true; else request.status = result.status;
          render();
        }).catch(function (error) {
          request.waiting = false; request.error = error.status === 401 ? b('The code is wrong or expired. Request a new code if needed.', '验证码错误或已过期，请重试或重新申请。')
            : error.status === 429 ? b('Please wait a minute before requesting another code.', '请稍候一分钟再申请验证码。')
            : b('Could not submit the request. Please try again.', '暂时无法提交申请，请重试。'); render();
        });
      });
      root.appendChild(form);
    }
    root.appendChild(h('button', { class: 'btn ghost', type: 'button', disabled: request.waiting, text: b('Back to sign-in', '返回登录'), onclick: function () { request.open = false; render(); } }));
    return root;
  }

  function rememberExport(format) {
    if (!S.me) return;
    api('POST', 'api/preferences', { export_format: format }).then(function (preferences) { S.me.preferences = preferences; }).catch(function () {});
  }

  function membersView() {
    if (!S.members) return skeleton('list');
    var active = S.members.members.filter(function (member) { return member.active; }).length;
    var root = h('section', { class: 'members-panel' }, h('h2', { text: b('Invited members', '受邀成员') }),
      h('p', { text: b('Active members: ', '已启用成员：') + active + ' / ' + S.members.limit }),
      h('p', { class: 'hint', text: b('Adding an email grants access. No invitation email is sent automatically. Share the private link with the person yourself.', '添加邮箱即授予访问权限，系统不会自动发送邀请邮件。请自行把私人链接分享给对方。') }));
    function save(body) {
      api('POST', 'api/members', body).then(function (data) { S.members = data; render(); }).catch(function (error) {
        toast(error.code === 'member-limit' ? b('The group is full. Remove access from a member first.', '成员名额已满，请先停用一位成员。') : b('Could not change this invitation.', '无法修改此邀请。'));
      });
    }
    S.members.members.forEach(function (member) {
      var card = h('div', { class: 'card' }, h('strong', { text: member.name || member.email || b('Existing Telegram member', '原有 Telegram 成员') }));
      if (member.email) card.appendChild(h('p', { text: member.email }));
      else {
        var email = h('input', { type: 'email', placeholder: b('Email for this person', '此成员的邮箱'), 'aria-label': b('Email for this person', '此成员的邮箱') });
        card.appendChild(email);
        card.appendChild(h('button', { class: 'btn', type: 'button', text: b('Link email', '绑定邮箱'), onclick: function () {
          if (email.checkValidity() && email.value) save({ uid: member.uid, email: email.value, active: member.active, name: member.name || '' });
        } }));
      }
      if (!member.admin) card.appendChild(h('button', { class: 'btn ghost', type: 'button', text: member.active ? b('Revoke access', '停用访问') : b('Restore access', '恢复访问'), onclick: function () {
        if (!member.active || window.confirm(b('Revoke access for this person? Their files will continue to expire automatically; their preferences stay saved.', '停用此成员？文件将继续按时清理，个人偏好会保留。'))) save({ uid: member.uid, active: !member.active, email: member.email, name: member.name || '' });
      } }));
      root.appendChild(card);
    });
    var form = h('form', { class: 'card' });
    var address = h('input', { type: 'email', required: true, placeholder: 'name@example.com', 'aria-label': b('New member email', '新成员邮箱') });
    var name = h('input', { type: 'text', maxlength: 60, placeholder: b('Name (optional)', '姓名（选填）'), 'aria-label': b('New member name', '新成员姓名') });
    form.appendChild(h('h3', { text: b('Add an invitation', '添加邀请') })); form.appendChild(address); form.appendChild(name);
    form.appendChild(h('button', { class: 'btn', type: 'submit', text: b('Add invitation', '添加邀请') }));
    form.addEventListener('submit', function (event) { event.preventDefault(); save({ email: address.value.trim(), name: name.value.trim() }); });
    root.appendChild(form); return root;
  }

  async function startSignIn() {
    var consent = shellConsent();
    if (consent && !await consent.ask('glaud')) return;
    clearTimeout(loginTimer);
    loginAttempt = { loading: true }; render();
    var attempt = loginAttempt;
    api('POST', 'api/auth/start', {}).then(function (data) {
      if (loginAttempt !== attempt) return;
      loginAttempt = data; render(); pollSignIn(data);
    }).catch(function () {
      loginAttempt = { error: b('Could not start sign-in. Please try again.', '暂时无法登录，请重试。') }; render();
    });
  }

  function pollSignIn(attempt) {
    if (loginAttempt !== attempt) return;
    loginTimer = setTimeout(function () {
      api('POST', 'api/auth/finish', {}).then(function (result) {
        if (loginAttempt !== attempt) return;
        if (result.status === 'pending') { pollSignIn(attempt); return; }
        loginAttempt = null; S.fatal = null;
        api('GET', 'api/me').then(function (me) { acceptMe(me); route(); }).catch(function () { setFatal('open'); });
      }).catch(function (err) {
        if (loginAttempt !== attempt) return;
        if (err.status === 410 || err.status === 403) {
          loginAttempt = { error: b('This sign-in has expired or is unavailable. Start again.', '登录已过期或不可用，请重新开始。') }; render();
        } else pollSignIn(attempt);
      });
    }, 2500);
  }

  function uploadMessage() {
    if (!uploadState) return '';
    if (uploadState.error) return uploadState.error;
    return b('Uploading ', '正在上传 ') + Math.floor(100 * uploadState.offset / uploadState.file.size) + '%';
  }

  function uploadPanel() {
    var panel = h('section', { class: 'upload-panel' }, h('h2', { text: b('New recording', '新录音') }));
    panel.appendChild(h('p', { class: 'hint', text: b('Audio or video, up to 2 GB. Keep this window open while uploading. Audio is removed 7 days after processing; transcripts after 30 days. Your language, export choices and saved name suggestions stay with your account.', '音频或视频，最大 2 GB。上传时请保持窗口打开。处理完成 7 天后清理音频，30 天后清理逐字稿。账号保留语言、导出偏好和姓名建议。') }));
    panel.appendChild(h('p', { class: 'hint', id: 'storage-summary', text: storageSummary() }));
    if (uploadState && uploadState.running) {
      panel.appendChild(h('p', { text: uploadState.file.name }));
      panel.appendChild(h('progress', { id: 'upload-progress', max: uploadState.file.size, value: uploadState.offset, 'aria-label': b('Upload progress', '上传进度') }));
      panel.appendChild(h('p', { id: 'upload-status', role: 'status', text: uploadMessage() }));
      panel.appendChild(h('button', { class: 'btn ghost', type: 'button', text: t('cancel'), onclick: function () {
        var old = uploadState; old.running = false;
        if (old.xhr) old.xhr.abort();
        if (old.id) api('DELETE', 'api/uploads/' + old.id).catch(function () {});
        uploadState = null; render(true);
      } }));
    } else {
      var field = h('input', { id: 'recording-file', type: 'file', accept: '.wav,.mp3,.m4a,.aac,.flac,.ogg,.oga,.opus,.webm,.mkv,.mp4,.mov,.3gp,.wma,.amr,audio/*,video/*' });
      panel.appendChild(h('label', { for: 'recording-file', text: b('Choose a recording', '选择录音文件') }));
      panel.appendChild(field);
      panel.appendChild(h('button', { class: 'btn', type: 'button', text: b('Upload and transcribe', '上传并转写'), onclick: function () {
        var file = field.files && field.files[0];
        if (!file) { field.focus(); return; }
        beginUpload(file);
      } }));
      if (uploadState && uploadState.error) panel.appendChild(h('p', { role: 'alert', text: uploadState.error }));
    }
    return panel;
  }

  function storageSummary() {
    if (!S.storage) return '';
    var used = (S.storage.used_bytes / 1073741824).toFixed(2), limit = (S.storage.limit_bytes / 1073741824).toFixed(0);
    return b('Storage: ', '存储：') + used + ' / ' + limit + ' GiB; ' + S.storage.recordings + ' / ' + S.storage.recording_limit + b(' recordings.', ' 份录音。');
  }

  function chunkUpload(state, bytes) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest(); state.xhr = xhr;
      xhr.open('PUT', 'api/uploads/' + state.id); xhr.timeout = 120000;
      xhr.setRequestHeader('X-Glaud-Request', '1');
      xhr.setRequestHeader('X-Telegram-Init-Data', initData);
      xhr.setRequestHeader('X-Upload-Offset', String(state.offset));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = function (event) {
        var progress = $('upload-progress'), status = $('upload-status');
        if (progress) progress.value = state.offset + event.loaded;
        if (status) status.textContent = b('Uploading ', '正在上传 ') + Math.floor(100 * (state.offset + event.loaded) / state.file.size) + '%';
      };
      xhr.onload = function () {
        var data; try { data = JSON.parse(xhr.responseText); } catch (_) { data = {}; }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else { var error = new Error(data.error || 'upload-failed'); error.status = xhr.status; reject(error); }
      };
      xhr.onerror = xhr.ontimeout = function () { reject(new Error('network')); };
      xhr.onabort = function () { reject(new Error('cancelled')); };
      xhr.send(bytes);
    });
  }

  async function beginUpload(file) {
    if (!file.size || file.size > (S.me.max_bytes || 2147483648)) {
      toast(b('Choose a non-empty recording up to 2 GB.', '请选择非空且不超过 2 GB 的录音。')); return;
    }
    var state = { file: file, offset: 0, running: true, id: null }; uploadState = state; render(true);
    try {
      var created = await api('POST', 'api/uploads', { name: file.name, size: file.size, mime: file.type });
      state.id = created.upload_id;
      if (!state.running) { await api('DELETE', 'api/uploads/' + state.id); return; }
      var retries = 0;
      while (state.running && state.offset < file.size) {
        try {
          var result = await chunkUpload(state, file.slice(state.offset, state.offset + created.chunk_size));
          state.offset = result.offset; retries = 0;
        } catch (err) {
          if (!state.running) return;
          if (err.status && err.status !== 409 && err.status < 500) throw err;
          if (++retries > 3) throw err;
          await new Promise(function (resolve) { setTimeout(resolve, retries * 1000); });
          var saved = await api('GET', 'api/uploads/' + state.id); state.offset = saved.offset;
        }
      }
      if (!state.running) return;
      var job = await api('POST', 'api/uploads/' + state.id + '/complete', {});
      state.running = false; uploadState = null; S.jobs = null;
      toast(b('Recording received. Transcription is queued.', '录音已收到，正在排队转写。'));
      location.hash = '#/job/' + job.job_id;
    } catch (err) {
      if (!state.running) return;
      state.running = false;
      var messages = {
        'unsupported-format': b('Choose an audio or video file in one of the listed formats.', '请选择支持的音频或视频文件。'),
        'upload-limit': b('Two uploads are already open. Cancel one or try later.', '已有两个上传任务，请取消一个或稍后重试。'),
        'queue-full': b('Five recordings are already waiting. Try again after one finishes.', '已有五个录音等待处理，请在一个完成后重试。'),
        'storage-full': b('The server has no room for this recording. Try again later.', '服务器空间不足，请稍后重试。')
        ,'account-storage-full': b('Your account storage is full. Delete an older recording or wait for cleanup.', '账号空间已满，请删除旧录音或等待自动清理。')
        ,'recording-limit': b('You have reached the saved recording limit. Delete an older recording first.', '已达到录音保存数量上限，请先删除旧录音。')
      };
      state.error = messages[err.message] || b('Upload stopped. Check your connection and try again.', '上传已停止。请检查网络后重试。');
      if (state.id) api('DELETE', 'api/uploads/' + state.id).catch(function () {});
      render(true);
    }
  }

  function setLang(l, persist) {
    S.lang = normLang(l) || 'zh';
    if (persist) { try {
      var consent = shellConsent();
      if (inTelegram || (consent && consent.allows('lasting'))) localStorage.setItem(inTelegram ? 'glaud-lang' : 'kus98:glaud-lang', S.lang);
    } catch (e) { /* ignore */ } }
    if (persist && S.me) api('POST', 'api/preferences', { language: S.lang }).then(function (preferences) { S.me.preferences = preferences; }).catch(function () {});
    render(true);
  }

  function boot() {
    if (tg) {
      try { tg.ready(); tg.expand(); } catch (e) { /* ignore */ }
      try { if (inTelegram && tg.setHeaderColor && tg.isVersionAtLeast && tg.isVersionAtLeast('6.1')) tg.setHeaderColor('bg_color'); } catch (e) { /* ignore */ }
    }
    var stored = null;
    try { stored = localStorage.getItem(inTelegram ? 'glaud-lang' : 'kus98:glaud-lang'); } catch (e) { /* ignore */ }
    var tgLang = '';
    try { tgLang = String(tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code || ''); } catch (e) { /* ignore */ }
    var storedLang = LANGS.indexOf(stored) >= 0 ? stored : null;
    S.lang = storedLang || (inTelegram ? langFromTelegram(tgLang) : (normLang(navigator.language) || 'en'));

    var sel = $('lang');
    LANGS.forEach(function (code) {
      var o = h('option', { value: code, text: LANG_NAMES[code] });
      o.setAttribute('lang', code);
      sel.appendChild(o);
    });
    sel.addEventListener('change', function () { haptic('select'); setLang(sel.value, true); });
    $('back').addEventListener('click', function () { location.hash = '#/'; });
    $('members').addEventListener('click', function () { location.hash = '#/members'; });
    $('signout').addEventListener('click', function () {
      if (uploadState && uploadState.running) { toast(b('Cancel the upload before signing out.', '请先取消上传再退出登录。')); return; }
      api('POST', 'api/auth/logout', {}).then(function () {
        clearTimeout(S.timer); S.me = null; S.jobs = null; S.job = null; S.sig = ''; location.hash = '#/'; setFatal('open');
      }).catch(function () { toast(t('net_error')); });
    });
    window.addEventListener('hashchange', function () { if (!S.fatal) route(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && !S.fatal) schedulePoll(); });

    render();
    api('GET', 'api/me').then(function (me) {
      acceptMe(me);
      if (inTelegram && !storedLang && me && LANGS.indexOf(me.lang) >= 0) S.lang = me.lang;
      route();
    }).catch(function (e) {
      if (!S.fatal) { S.failedLoad = true; render(); }
    });
  }

  boot();
})();
