// ============================================================
//  overlay.js  -  Learnify v2.0.0
//  Self-contained quiz overlay. No dependencies on other files
//  except lfy_fmt() which is defined in ai-config.js (loaded first).
// ============================================================

class QuizOverlay {
  constructor(onAnswer) {
    this.onAnswer   = onAnswer; // fn(signal, question, userAnswer)
    this.el         = null;
    this.retryCount = 0;
    this.currentQ   = null;
  }

  _q(sel) { return this.el.querySelector(sel); }

  // Idempotent - safe to call multiple times
  inject() {
    if (document.getElementById("learnify-overlay")) {
      this.el = this.el || document.getElementById("learnify-overlay");
      return;
    }
    this.el    = document.createElement("div");
    this.el.id = "learnify-overlay";
    this.el.classList.add("hidden");
    this.el.innerHTML = `
      <div class="lfy-card" id="lfy-card">
        <div class="lfy-header">
          <div class="lfy-badge">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z"/>
            </svg>
            <span>Learnify</span>
          </div>
          <div class="lfy-progress-wrap">
            <div class="lfy-progress-bar" id="lfy-progress"></div>
          </div>
          <span class="lfy-chunk-label" id="lfy-chunk-label">Question 1</span>
        </div>

        <p class="lfy-question-text" id="lfy-question-text"></p>

        <div class="lfy-options" id="lfy-options"></div>

        <div class="lfy-feedback hidden" id="lfy-feedback">
          <div class="lfy-feedback-icon" id="lfy-feedback-icon"></div>
          <div style="flex:1;min-width:0">
            <p class="lfy-feedback-text" id="lfy-feedback-text"></p>
            <p class="lfy-explanation"   id="lfy-explanation"></p>
            <div class="lfy-meta-row hidden" id="lfy-meta-row">
              <span class="lfy-meta-item" id="lfy-ref-ts"></span>
              <span class="lfy-meta-item" id="lfy-chunk-sum"></span>
            </div>
          </div>
        </div>

        <div class="lfy-actions">
          <button class="lfy-btn lfy-btn-ghost"          id="lfy-skip-btn">Skip</button>
          <button class="lfy-btn lfy-btn-rewind hidden"  id="lfy-rewind-btn">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <polyline points="1 4 1 10 7 10"/>
              <path d="M3.51 15a9 9 0 1 0 .49-3.1"/>
            </svg>
            Replay section
          </button>
          <button class="lfy-btn lfy-btn-primary"        id="lfy-submit-btn">Submit</button>
          <button class="lfy-btn lfy-btn-primary hidden" id="lfy-continue-btn">Continue ›</button>
        </div>
      </div>
    `;
    document.body.appendChild(this.el);
    this._bindEvents();
  }

  _bindEvents() {
    this._q("#lfy-submit-btn")  .addEventListener("click", () => this._submit());
    this._q("#lfy-continue-btn").addEventListener("click", () => this._continue());
    this._q("#lfy-skip-btn")    .addEventListener("click", () => this._skip());
    this._q("#lfy-rewind-btn")  .addEventListener("click", () => this._rewind());
  }

  show(question, chunkIndex, totalChunks) {
    this.currentQ   = question;
    this.retryCount = 0;
    this.inject();

    const pct = totalChunks > 0 ? (chunkIndex / totalChunks) * 100 : 0;
    this._q("#lfy-progress")     .style.width  = pct + "%";
    this._q("#lfy-chunk-label")  .textContent  = "Question " + (chunkIndex + 1) + " of " + totalChunks;
    this._q("#lfy-question-text").textContent  = question.text || "";

    this._q("#lfy-feedback")    .classList.add("hidden");
    this._q("#lfy-continue-btn").classList.add("hidden");
    this._q("#lfy-rewind-btn")  .classList.add("hidden");
    this._q("#lfy-submit-btn")  .classList.remove("hidden");
    this._q("#lfy-skip-btn")    .classList.remove("hidden");

    this._renderOptions(question);
    this.el.style.display = "";
    this.el.classList.remove("hidden");
    this.el.classList.add("lfy-visible");
  }

  _renderOptions(question) {
    const container = this._q("#lfy-options");
    container.innerHTML = "";

    const makeBtn = (value, html, extra) => {
      const btn = document.createElement("button");
      btn.className     = "lfy-option" + (extra ? " " + extra : "");
      btn.dataset.value = value;
      btn.innerHTML     = html;
      btn.addEventListener("click", () => {
        container.querySelectorAll(".lfy-option").forEach(b => b.classList.remove("selected"));
        btn.classList.add("selected");
      });
      return btn;
    };

    if (question.type === "multiple_choice") {
      (question.options || []).forEach(opt => {
        const letter = opt.charAt(0);
        const text   = opt.slice(3);
        container.appendChild(makeBtn(
          letter,
          "<span class='lfy-opt-letter'>" + letter + "</span><span>" + text + "</span>"
        ));
      });
    } else if (question.type === "true_false") {
      ["True", "False"].forEach(label => {
        container.appendChild(makeBtn(label.toLowerCase(), label, "lfy-option--tf"));
      });
    }
  }

  _submit() {
    const q        = this.currentQ;
    const selected = this._q(".lfy-option.selected");
    if (!selected) { this._shake(); return; }

    let userAnswer = selected.dataset.value;
    if (q.type === "true_false") userAnswer = (userAnswer === "true");

    const isCorrect = this._checkAnswer(q, userAnswer);

    if (isCorrect) {
      this._markCorrect(q);
      this._showFeedback(true, q.explanation || "");
      this.onAnswer(true, q, userAnswer);
      this._q("#lfy-submit-btn")  .classList.add("hidden");
      this._q("#lfy-continue-btn").classList.remove("hidden");
      this._q("#lfy-skip-btn")    .classList.add("hidden");
    } else {
      this.retryCount++;
      if (this.retryCount < 2) {
        this._markWrong(selected);
        this._showFeedback(false, "Not quite — try again!");
      } else {
        this._markCorrect(q);
        this._showFeedback(false,
          "Correct answer: " + this._correctLabel(q) + "  —  " + (q.explanation || "")
        );
        this.onAnswer(false, q, userAnswer);
        this._q("#lfy-submit-btn")  .classList.add("hidden");
        this._q("#lfy-continue-btn").classList.remove("hidden");
        this._q("#lfy-rewind-btn")  .classList.remove("hidden");
        this._q("#lfy-skip-btn")    .classList.add("hidden");
      }
    }
  }

  _checkAnswer(q, userAnswer) {
    if (q.type === "multiple_choice")
      return String(userAnswer).toUpperCase() === String(q.correctAnswer).toUpperCase();
    if (q.type === "true_false")
      return Boolean(userAnswer) === Boolean(q.correctAnswer);
    return false;
  }

  _correctLabel(q) {
    if (q.type === "multiple_choice") {
      const opt = (q.options || []).find(o => o.startsWith(q.correctAnswer));
      return opt || q.correctAnswer;
    }
    return q.correctAnswer ? "True" : "False";
  }

  _markCorrect(q) {
    this._q("#lfy-options").querySelectorAll(".lfy-option").forEach(btn => {
      const v = btn.dataset.value;
      if (String(v).toUpperCase() === String(q.correctAnswer).toUpperCase()
       || v === String(q.correctAnswer).toLowerCase()) {
        btn.classList.add("correct");
      }
    });
  }

  _markWrong(btn) {
    btn.classList.add("wrong");
    setTimeout(() => btn.classList.remove("wrong", "selected"), 800);
  }

  _showFeedback(isCorrect, message) {
    const q  = this.currentQ;
    const fb = this._q("#lfy-feedback");
    fb.classList.remove("hidden", "lfy-correct", "lfy-incorrect");
    fb.classList.add(isCorrect ? "lfy-correct" : "lfy-incorrect");
    this._q("#lfy-feedback-icon").textContent = isCorrect ? "\u2713" : "\u2717";
    this._q("#lfy-feedback-text").textContent = isCorrect ? "Correct!" : "Incorrect";
    this._q("#lfy-explanation")  .textContent = message || "";

    const metaRow = this._q("#lfy-meta-row");
    const tsEl    = this._q("#lfy-ref-ts");
    const sumEl   = this._q("#lfy-chunk-sum");

    if (q && (q.referenceTimestamp != null || q.chunkSummary)) {
      metaRow.classList.remove("hidden");
      if (q.referenceTimestamp != null) {
        tsEl.textContent   = "\uD83D\uDCCD " + lfy_fmt(q.referenceTimestamp) + " in video";
        tsEl.style.display = "";
      } else {
        tsEl.style.display = "none";
      }
      if (q.chunkSummary) {
        sumEl.textContent   = "\uD83D\uDCDD " + q.chunkSummary;
        sumEl.style.display = "";
      } else {
        sumEl.style.display = "none";
      }
    } else {
      metaRow.classList.add("hidden");
    }
  }

  _shake() {
    const card = this._q("#lfy-card");
    card.classList.add("lfy-shake");
    setTimeout(() => card.classList.remove("lfy-shake"), 500);
  }

  _continue() { this.hide(); this.onAnswer("continue", this.currentQ, null); }
  _skip()     { this.hide(); this.onAnswer("skip",     this.currentQ, null); }

  _rewind() {
    const q     = this.currentQ;
    const video = document.querySelector("video");
    if (video && q?.chunkStart != null) {
      video.currentTime = q.chunkStart;
      video.play();
    }
    this.hide();
  }

  hide() {
    if (this.el) {
      this.el.style.display = "none";
      this.el.classList.remove("lfy-visible");
      this.el.classList.add("hidden");
    }
  }

  forceHide() { this.hide(); }
  forceShow() {
    if (this.el && this.currentQ) {
      this.el.style.display = "";
      this.el.classList.remove("hidden");
      this.el.classList.add("lfy-visible");
    }
  }
}
