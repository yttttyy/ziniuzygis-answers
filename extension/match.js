/* Нечёткое сопоставление текста.
   Используется и content-скриптом (вопрос на странице ↔ база),
   и popup (поиск). Общий файл, чтобы логика не разъезжалась. */
(function (root) {
  "use strict";

  // U+0300..U+036F — комбинируемые диакритические знаки
  var COMBINING = new RegExp("[\\u0300-\\u036f]", "g");

  var LT_MAP = {
    "ą": "a", "č": "c", "ę": "e", "ė": "e", "į": "i",
    "š": "s", "ų": "u", "ū": "u", "ž": "z"
  };

  // Служебные слова викторины — не несут смысла при сравнении
  var STOP = new Set([
    "kas", "kaip", "kur", "kada", "kodel", "kiek", "koks", "kokia", "kokie", "kokios",
    "kuris", "kuri", "kurie", "kurios", "yra", "buti", "tai", "bet", "arba", "kad",
    "the", "and", "for", "atsakyk", "pagalvok", "ir", "apie", "savo", "tavo", "gali",
    "nezinai", "atsakyma", "rasi", "cia", "pasirink", "irasyk", "pazymek"
  ]);

  function normalize(s) {
    if (!s) return "";
    var out = String(s).toLowerCase();
    out = out.replace(/[ąčęėįšųūž]/g, function (c) { return LT_MAP[c] || c; });
    // диакритика прочих языков
    out = out.normalize("NFD").replace(COMBINING, "");
    return cleanup(out);
  }

  /* То же самое, но литовские буквы остаются как есть: «Užgavėnės» ≠ «Užgavenės». */
  function normalizeStrict(s) {
    if (!s) return "";
    return cleanup(String(s).normalize("NFC").toLowerCase());
  }

  function cleanup(out) {
    out = out.replace(/[«»„“”"'`’‘]/g, " ");
    // оставляем латиницу, кириллицу и цифры; остальное — разделители
    out = out.replace(/[^a-z0-9ąčęėįšųūžа-яё%]+/g, " ");
    // "20 %" на сайте и "20%" в базе — одно и то же; без этого "%" отрывается
    // в отдельный токен, отбрасывается по длине, и сравнение даёт 0
    out = out.replace(/(\d)\s+%/g, "$1%");
    return out.replace(/\s+/g, " ").trim();
  }

  function tokens(s) {
    var n = normalize(s);
    if (!n) return [];
    return n.split(" ").filter(function (t) {
      if (!t) return false;
      if (/^\d+%?$/.test(t)) return true;   // числа значимы: "15", "2035", "44%"
      return t.length >= 3 && !STOP.has(t);
    });
  }

  /* Подробная оценка похожести двух текстов.
     score    — итог 0..1 (учитывает и вхождение более короткого текста в длинный)
     dice     — сбалансированность совпадения; нужен для разрешения ничьих
     conf     — уверенность для показа: 1 только у одинаковых текстов. score
                насыщается до 1, как только короткий текст целиком входит в
                длинный, поэтому общая фраза «Koks žodis yra praleistas?»
                «совпадала на 100%» с любым вопросом, где она встречается */
  function scoreDetail(a, b) {
    var na = normalize(a), nb = normalize(b);
    if (!na || !nb) return { score: 0, dice: 0, conf: 0 };
    if (na === nb) return { score: 1, dice: 1, conf: 1 };

    var ta = new Set(tokens(a));
    var tb = new Set(tokens(b));
    if (!ta.size || !tb.size) return { score: 0, dice: 0, conf: 0 };

    var inter = 0;
    ta.forEach(function (t) { if (tb.has(t)) inter++; });
    var dice = (2 * inter) / (ta.size + tb.size);

    // Вопрос на странице может быть длиннее/короче записи в базе —
    // учитываем, насколько полно меньшее множество покрыто большим.
    var coverage = inter / Math.min(ta.size, tb.size);

    var bonus = 0;
    if (na.length > 12 && (na.indexOf(nb) >= 0 || nb.indexOf(na) >= 0)) bonus = 0.25;

    var sc = Math.min(1, Math.max(dice, coverage * 0.85) + bonus);
    return { score: sc, dice: dice, conf: Math.min(0.99, (sc + dice) / 2) };
  }

  function score(a, b) { return scoreDetail(a, b).score; }

  /* Насколько точно совпадает написание - с литовскими буквами и регистром.
     Нужна только для ничьих: 2 - текст идентичен, иначе 0..1. */
  function exactness(a, b) {
    var ra = String(a || "").normalize("NFC").replace(/\s+/g, " ").trim();
    var rb = String(b || "").normalize("NFC").replace(/\s+/g, " ").trim();
    if (ra === rb) return 2;
    var ta = new Set(normalizeStrict(a).split(" "));
    var tb = new Set(normalizeStrict(b).split(" "));
    var inter = 0;
    ta.forEach(function (t) { if (tb.has(t)) inter++; });
    return (2 * inter) / (ta.size + tb.size);
  }

  /* Индекс самого похожего текста: сначала key (score или conf), затем dice,
     затем точность написания. Последнее важно для вопросов на орфографию, где варианты
     «Užgavenės / Užgavėnės» без диакритики неразличимы. */
  function pickBest(text, texts, key) {
    var best = null;
    for (var i = 0; i < texts.length; i++) {
      var d = scoreDetail(text, texts[i]);
      if (best) {
        if (d[key] < best[key]) continue;
        if (d[key] === best[key]) {
          if (d.dice < best.dice) continue;
          if (d.dice === best.dice &&
              exactness(text, texts[i]) <= exactness(text, texts[best.index])) continue;
        }
      }
      best = { index: i, score: d.score, dice: d.dice, conf: d.conf };
    }
    return best;
  }

  /* Лучшее совпадение из списка записей базы.
     items: [{q, a, ...}]  → {entry, score, conf, index} | null

     Порог проверяем по score, а выбираем по conf. По одному score короткие
     обрывки вроде «Nepamiršk, kad gali rinktis net kelis atsakymus!»
     полностью покрываются любым длинным вопросом, набирают те же 1.0
     и перехватывают чужие ответы. */
  function bestMatch(text, items, threshold) {
    var th = typeof threshold === "number" ? threshold : 0.5;
    var best = pickBest(text, items.map(function (x) { return x.q; }), "conf");
    if (!best || best.score < th) return null;
    return {
      entry: items[best.index], score: best.score, dice: best.dice,
      conf: best.conf, index: best.index
    };
  }

  /* Лучший из вариантов на странице для сохранённого ответа.
     options: [{el, text}] → {option, score} | null

     Ничьи разрешаем по dice — так же, как в bestMatch. Без этого ответ
     «Pietų Prūsija» одинаково хорошо ложится и на «Prūsija» (короткий вариант
     целиком входит в ответ, score 1.0), и побеждал бы тот, что выше в списке.
     Если и dice равен, решает точное написание - см. pickBest. */
  function bestOption(answerText, options, threshold) {
    var th = typeof threshold === "number" ? threshold : 0.45;
    var best = pickBest(answerText, options.map(function (o) { return o.text; }), "score");
    if (!best || best.score < th) return null;
    return { option: options[best.index], score: best.score, dice: best.dice };
  }

  /* Оттенок (HSL) для цвета подсказки: 100% - зелёный #22c55e, дальше через
     жёлтый к красному на 50% и ниже. */
  function hue(conf) {
    var k = Math.max(0, Math.min(1, (conf - 0.5) / 0.5));
    return Math.round(k * 142);
  }

  root.QAMatch = {
    hue: hue,
    normalize: normalize,
    tokens: tokens,
    score: score,
    scoreDetail: scoreDetail,
    bestMatch: bestMatch,
    bestOption: bestOption
  };
})(typeof window !== "undefined" ? window : self);
