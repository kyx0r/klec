/* ytadblock.js -- YouTube adblocker userscript for surf.
 *
 * surf registers every ~/.config/surf/userscripts/*.js with the
 * WebKitUserContentManager at DOCUMENT_START in all frames, in the page's
 * own world, so these hooks are live before the first page script runs and
 * therefore before it fires its ad requests.
 *
 * Playback only, on purpose. The earlier network layer (stubbed
 * XHR/fetch/beacon answers for ad requests) and DOM layer (injected
 * hiding CSS, deleting ad nodes) are exactly what YouTube's
 * adblock detection fingerprints, and they kept the ads from ever
 * reaching this layer at all. So ad requests are left alone and ad
 * nodes are left in the DOM; this script only watches the player,
 * presses the player's own skip/close controls, fast-forwards the
 * ad that still plays, and resumes the main video afterwards.
 */
(function () {
	'use strict';

	if (window.__ytadblock)
		return;
	window.__ytadblock = 1;

	var HOST = location.hostname;
	var ONYTHOST = /(^|\.)(youtube(-nocookie)?\.com|youtu\.be)$/i.test(HOST);
	/* ?ytadblock=1 forces the script on any host, for local testing. */
	/* Debug channel: report() also posts to surf's ytad handler (surf.c consolemessage) for stderr. The beacon below is off unless ?ytadreport=1 is in the URL. Reports go over
	 * HTTPS because an http:// endpoint is mixed-content-blocked from https
	 * pages, which is exactly what youtube.com is; surf is run with -t so the
	 * self-signed cert is accepted. */
	var REPORT = location.href.indexOf('ytadreport=1') !== -1
	           ? 'https://127.0.0.1:8443/r' : null;
	var stats = { play: 0 };

	function report(kind, data) {
		try {
			var p = JSON.stringify({
				k: kind, h: HOST, u: location.href,
				d: data === undefined ? null : data,
				s: [ stats.play ]
			});
			try { window.webkit.messageHandlers.ytad.postMessage(kind + ' ' + p); } catch (e) {}
			if (REPORT && navigator.sendBeacon)
				navigator.sendBeacon(REPORT, p);
		} catch (e) {}
	}

	/* Always report, on every host: this is the proof that surf injected the
	 * userscript at DOCUMENT_START at all. */
	report('load');

	var ACTIVE = ONYTHOST || location.href.indexOf('ytadblock=1') !== -1;
	if (!ACTIVE)
		return;

	/* ------------------------------------------------------------------ *
	 * 3. playback layer
	 * ------------------------------------------------------------------ */

	/* YouTube's skip control is a custom element wrapping a real <button>;
	 * clicking the host does nothing, so prefer the innermost button and fall
	 * back to a full pointer/mouse sequence on whatever is actually visible. */
	var SKIPSEL = [
		'ytp-skip-ad-button-renderer button',
		'.ytp-ad-skip-button button',
		'.ytp-ad-skip-button-modern button',
		'button.ytp-ad-skip-button',
		'button.ytp-skip-ad-button',
		'.ytp-ad-skip-button-slot button',
		'.ytp-ad-skip-button',
		'.ytp-ad-skip-button-modern',
		'.ytp-skip-ad-button'
	];

	/* Overlay ads carry no instream skip control, only a close button. */
	var OVERCLOSE = [
		'ytp-ad-overlay-close-button-renderer button',
		'ytp-ad-overlay-close-button-renderer',
		'.ytp-ad-overlay-close-button button',
		'.ytp-ad-overlay-close-button slot',
		'.ytp-ad-overlay-close-button',
		'.ytp-ad-overlay-slot .ytp-ad-overlay-close-button',
		'.ytp-ad-image-overlay .ytp-ad-overlay-close-button',
		'.ytp-ad-overlay-close'
	];

	/* Markers meaning "an ad is on screen right now". */
	var ADMARK = [
		'.ytp-ad-skip-button', '.ytp-ad-skip-button-modern',
		'ytp-skip-ad-button-renderer', '.ytp-ad-player-overlay',
		'.ytp-ad-duration-remaining', '#movie_player.ad-interrupting',
		'.ad-interrupting', 'video#ad_movie_player',
		/* An overlay ad is an ad even with no video of its own. */
		'.ytp-ad-overlay-slot', '.ytp-ad-image-overlay',
		'.ytp-ad-text-overlay'
	];

	function shown(el) {
		if (!el)
			return false;
		var r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	}

	function anysel(list) {
		for (var i = 0; i < list.length; i++)
			if (document.querySelector(list[i]))
				return list[i];
		return null;
	}

	/* The skip button exists in the DOM, hidden, before any ad does, so an ad
	 * is only "showing" when one of its markers is actually on screen. */
	function anyshown(list) {
		for (var i = 0; i < list.length; i++) {
			var els = document.querySelectorAll(list[i]);
			for (var j = 0; j < els.length; j++)
				if (shown(els[j]))
					return list[i];
		}
		return null;
	}

	var lastpress = 0;

	function presskip() {
		/* The loop runs every frame; one press per 150ms is plenty. */
		var now = Date.now();
		if (now - lastpress < 150)
			return false;
		lastpress = now;

		for (var i = 0; i < SKIPSEL.length; i++) {
			var els = document.querySelectorAll(SKIPSEL[i]);
			for (var j = 0; j < els.length; j++) {
				var el = els[j];
				if (!shown(el))
					continue;
				var r = el.getBoundingClientRect();
				var o = {
					bubbles: true, cancelable: true, view: window,
					clientX: r.left + r.width / 2,
					clientY: r.top + r.height / 2
				};
				var seq = function (t) {
					try { t.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
					try { t.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e) {}
					try { t.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
					try { t.dispatchEvent(new MouseEvent('mouseup', o)); } catch (e) {}
					try { t.dispatchEvent(new MouseEvent('click', o)); } catch (e) {}
					try { t.click(); } catch (e) {}
				};
				seq(el);
				if (typeof el.closest === 'function') {
					var host = el.closest('ytp-skip-ad-button-renderer,' +
						'.ytp-ad-skip-button,.ytp-ad-skip-button-modern,' +
						'.ytp-skip-ad-button');
					if (host && host !== el && shown(host))
						seq(host);
				}
				stats.play++;
				report('play', 'skip:' + SKIPSEL[i]);
				return true;
			}
		}
		if (location.href.indexOf('ytadtest=1') !== -1 && !window.__ytadskipdiag) {
			window.__ytadskipdiag = 1;
			var d = [];
			for (var k = 0; k < SKIPSEL.length; k++) {
				var e2 = document.querySelectorAll(SKIPSEL[k]);
				if (e2.length) {
					var r2 = e2[0].getBoundingClientRect();
					d.push(SKIPSEL[k] + ' n=' + e2.length + ' ' +
					       Math.round(r2.width) + 'x' + Math.round(r2.height));
				}
			}
			report('skipdiag', d.join(' | ') || 'no candidates at all');
		}
		return false;
	}

	/* Overlay ads have no skip button of their own, just a close control in
	 * the corner; press it as well as the instream skip. That control is a
	 * custom element on the real player, so fire a whole pointer/mouse run
	 * plus a native click, and never press the same node twice. */
	function pressel(el, label, force) {
		if (el.__ytadpressed || (!force && !shown(el)))
			return false;
		el.__ytadpressed = 1;
		var r = el.getBoundingClientRect();
		var o = {
			bubbles: true, cancelable: true, view: window,
			clientX: r.left + r.width / 2,
			clientY: r.top + r.height / 2
		};
		try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e) {}
		try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('mouseup', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('click', o)); } catch (e) {}
		stats.play++;
		report('play', label);
		return true;
	}

	var lastclose = 0;

	function pressclose() {
		/* Same budget as the skip press: the loop runs every frame. */
		var now = Date.now();
		if (now - lastclose < 150)
			return false;
		lastclose = now;
		for (var i = 0; i < OVERCLOSE.length; i++) {
			var els = document.querySelectorAll(OVERCLOSE[i]);
			for (var j = 0; j < els.length; j++)
				if (pressel(els[j], 'overlay-close:' + OVERCLOSE[i]))
					return true;
		}
		return false;
	}

	function playvideo() {
		return document.querySelector('video.html5-main-video') ||
		       document.querySelector('video');
	}

	var wasad = false;

	/* Resume after an ad, without any key: 'k' toggles, so sent to a video
	 * that has already started again it pauses it, and YouTube's own state
	 * -- not the element's -- decides what 'k' means. v.play() does not
	 * toggle, so it is safe to re-assert until the playhead really moves.
	 * Whether the main video was playing is remembered from ad-free ticks
	 * and 'playing'/'pause' events only: during an ad the same element
	 * plays the ad, so its state at ad start says nothing about the main
	 * video. The first ad on a page the user has never driven defaults to
	 * resume: a pre-roll, where YouTube itself may have briefly played
	 * then paused the main video before the ad took over. */
	var lastplaying = 0;
	var lastpaused = 0;
	var wasplaying = false;
	var resumeuntil = 0;
	var resumev = null;
	var lastresume = 0;
	var resumect = -1;
	var lastct = 0;
	var goodticks = 0;
	var lastuser = 0;
	var userduringad = false;
	var seenuser = false;
	var adcount = 0;
	var resumeafter = 0;

	function resuming() {
		return !!(resumeuntil && Date.now() < resumeuntil);
	}

	/* Only keys that drive playback count as the user taking over:
	 * 'f' for fullscreen or 'm' for mute must not cancel a resume. */
	function isplaykey(e) {
		return e.key === ' ' || e.key === 'k' || e.key === 'K' ||
		       e.key === 'j' || e.key === 'l' ||
		       e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
		       e.key === 'ArrowUp' || e.key === 'ArrowDown';
	}

	function userrecent() {
		return Date.now() - lastuser < 1500;
	}

	/* Trusted input only: our own synthetic events are untrusted and must
	 * not cancel a resume, but a real key or pointer press wins over it. */
	function userinput(e) {
		if (!e.isTrusted)
			return;
		if (e.type === 'keydown' && !isplaykey(e))
			return;
		seenuser = true;
		lastuser = Date.now();
		if (wasad)
			userduringad = true;
		if (resuming()) {
			resumeuntil = 0;
			resumev = null;
			report('play', 'resume-cancel-user');
		}
	}
	window.addEventListener('keydown', userinput, true);
	window.addEventListener('pointerdown', userinput, true);

	document.addEventListener('playing', function (e) {
		if (e.target && String(e.target.tagName || '').toLowerCase() === 'video' &&
		    !anyshown(ADMARK))
			lastplaying = Date.now();
	}, true);
	/* Only a genuine pause transition counts: the element starts out
	 * paused at load, so polling v.paused would record a "user pause"
	 * before any video has ever played. A re-pause inside a resume
	 * window is YouTube undoing us, not the user. */
	document.addEventListener('pause', function (e) {
		if (e.target && String(e.target.tagName || '').toLowerCase() === 'video' &&
		    !e.target.ended && !resuming() && !anyshown(ADMARK))
			lastpaused = Date.now();
	}, true);

	/* Enforce the resume owed at ad end. Bounded, throttled, and closed
	 * only by playhead progress: v.paused reads false while the playhead
	 * is pinned during a source switch, and a resolved play() promise
	 * does not prove playback either. */
	function resumemain(v) {
		var now = Date.now();
		if (!resumeuntil || !resumev)
			return;
		if (v && v !== resumev) {
			resumeuntil = 0;
			resumev = null;
			return;
		}
		if (!v)
			return;
		if (now > resumeuntil) {
			resumeuntil = 0;
			resumev = null;
			report('play', 'resume-timeout');
			return;
		}
		if (!v || v.ended) {
			resumeuntil = 0;
			resumev = null;
			return;
		}
		if (userrecent()) {
			resumeuntil = 0;
			resumev = null;
			report('play', 'resume-cancel-user');
			return;
		}
		/* Grace for YouTube to resume on its own after a paused
		 * arrival; do not fight it with play() yet. */
		if (now < resumeafter)
			return;
		if (!isFinite(v.duration) || v.duration <= 0 ||
		    (v.readyState !== undefined && v.readyState < 1))
			return;
		var ct = v.currentTime || 0;
		if (resumect < 0) {
			resumect = ct;
			lastct = ct;
			goodticks = 0;
		} else {
			if (ct - lastct > 0.05)
				goodticks++;
			else
				goodticks = 0;
			lastct = ct;
			/* Two consecutive advancing ticks, not one jump: the
			 * source switch seeks the playhead to the resume
			 * position, which alone must not close the window. */
			if (goodticks >= 2 && ct - resumect > 0.5) {
				resumeuntil = 0;
				resumev = null;
				report('play', 'resume-ok');
				return;
			}
		}
		if (now - lastresume < 250)
			return;
		lastresume = now;
		var p;
		try {
			p = v.play();
		} catch (e) {
			report('play', 'resume-error:' + ((e && e.name) || 'unknown'));
			return;
		}
		if (p && typeof p.catch === 'function')
			p.catch(function (e) {
				report('play', 'resume-reject:' + ((e && e.name) || 'unknown'));
			});
		stats.play++;
		report('play', 'resume-main');
	}

	function playskip() {
		var v = playvideo();
		var mark = anyshown(ADMARK);

		/* A non-video overlay is a still panel with a link and a close
		 * button; no video marker ever reveals it, so probe for the close
		 * control on every pass, ad or no ad. */
		try { pressclose(); } catch (e) {}

		if (!mark) {
			if (wasad) {
				wasad = false;
				var resume = wasplaying && !userduringad &&
				             !userrecent() && !!v;
				report('adend', v ? {
					dur: +(v.duration || 0).toFixed(1),
					t: +v.currentTime.toFixed(1),
					resume: resume
				} : null);
				if (resume) {
					resumeuntil = Date.now() + 8000;
					resumeafter = Date.now() + 1000;
					resumev = v;
					resumect = -1;
					lastct = 0;
					goodticks = 0;
					lastresume = 0;
				} else {
					resumeuntil = 0;
					resumev = null;
					resumeafter = 0;
				}
				wasplaying = false;
				userduringad = false;
			}
			/* Ad gone: hand the player back the state we took from it,
			 * before any resume attempt, so play() runs at the user's
			 * rate and mute. */
			if (v && v.__ytadrate !== undefined) {
				try { v.playbackRate = v.__ytadrate; } catch (e) {}
				try { v.muted = v.__ytadmuted; } catch (e) {}
				delete v.__ytadrate;
				delete v.__ytadmuted;
			}
			if (v && !v.paused && !v.ended)
				lastplaying = Date.now();
			resumemain(v);
			return;
		}

		if (!wasad) {
			wasad = true;
			/* The element now plays the ad, so only the ad-free memory
			 * says whether the main video was playing. A resume still
			 * owed from a flickering marker in the same pod carries
			 * over instead of being re-decided on ad playback. */
			/* A pause seen ad-free and newer than the last playing
			 * observation is the user, not an ad artefact. With
			 * neither ever seen, this is a pre-roll on a fresh
			 * load: the main video was never given a chance to
			 * play, so assume the autoplay the page intends. */
			adcount++;
			if (resuming() || (adcount === 1 && !seenuser))
				wasplaying = true;
			else if (lastpaused && lastpaused > lastplaying &&
			         Date.now() - lastpaused < 2000)
				wasplaying = false;
			else if (Date.now() - lastplaying < 2000 ||
			         (!lastplaying && !lastpaused))
				wasplaying = true;
			else
				wasplaying = false;
			resumeuntil = 0;
			resumev = null;
			userduringad = false;
			report('adstart', v ? {
				mark: mark,
				dur: +(v.duration || 0).toFixed(1),
				t: +v.currentTime.toFixed(1),
				playing: wasplaying
			} : { mark: mark, playing: wasplaying });
		/* Pause on arrival, as if the user had paused
		 * (and seeked) before the ad: the seek-while-paused
		 * case resumed by itself, with nothing fighting it.
		 * The pause event is ignored above while an ad
		 * marker is shown. */
		if (v && !v.paused) {
			try { v.pause(); report('play', 'adpause'); } catch (e) {}
		}
		}

		if (v) {
			/* Silence first: the first audible frame is what users notice. */
			if (v.__ytadrate === undefined) {
				v.__ytadrate = v.playbackRate;
				v.__ytadmuted = v.muted;
			}
			v.muted = true;
			/* Ad stays paused from adstart: no adplay. Skip,
			 * jump-to-end and rate all work while paused. */

			if (v.duration && isFinite(v.duration)) {
				var end = v.duration - 0.15;
				try {
					var sl = v.seekable.length;
					if (sl && v.seekable.end(sl - 1) < end)
						end = v.seekable.end(sl - 1) - 0.05;
				} catch (e) {}
				/* One jump ends the ad, and it is re-applied every tick because
				 * YouTube keeps dragging the playhead back during a midroll. */
				if (v.currentTime < end - 0.1) {
					try { v.currentTime = end; stats.play++; report('play', 'jump-to-end'); } catch (e) {}
				}
			}
			/* YouTube resets the rate when an ad starts. */
			if (v.playbackRate < 16) {
				try { v.playbackRate = 16; } catch (e) {}
			}
		}

		presskip();
	}

	/* YouTube flags an ad by changing classes, so react to that mutation at
	 * once instead of waiting for the next poll. */
	function watchplay() {
		var pending = false;
		var mo = new MutationObserver(function () {
			if (pending)
				return;
			pending = true;
			requestAnimationFrame(function () {
				pending = false;
				try { playskip(); } catch (e) {}
			});
		});
		mo.observe(document.documentElement, {
			attributes: true, attributeFilter: ['class'],
			subtree: true, childList: true
		});
	}

	var frame = 0;
	function loop() {
		frame++;
		/* Every frame while an ad is up, roughly 4x a second otherwise. */
		if (anyshown(ADMARK) || (frame & 15) === 0)
			try { playskip(); } catch (e) {}
		requestAnimationFrame(loop);
	}

	if (document.documentElement)
		watchplay();
	else
		document.addEventListener('DOMContentLoaded', watchplay);
	requestAnimationFrame(loop);

	/* ?ytadtest=1 fakes an ad on the real player once it exists, so the seek,
	 * the mute and the skip all run against YouTube's own video element. */
	function adtest() {
		if (location.href.indexOf('ytadtest=1') === -1)
			return;
		setInterval(function () {
			var mp = document.querySelector('#movie_player');
			var v = playvideo();
			if (!mp || !v || !v.duration || anyshown(ADMARK))
				return;
			mp.classList.add('ad-interrupting');
			if (!document.querySelector('.ytp-ad-skip-button')) {
				var b = document.createElement('button');
				b.className = 'ytp-ad-skip-button';
				b.textContent = 'Skip ad';
				b.style.cssText = 'position:absolute;right:16px;bottom:60px;' +
					'z-index:1;background:#222;color:#fff;padding:10px 14px;border:0';
				b.addEventListener('click', function () {
					report('play', 'test-skip-button-clicked');
					mp.classList.remove('ad-interrupting');
					b.remove();
				});
				mp.appendChild(b);
			}
			report('adtest', { dur: +v.duration.toFixed(1), t: +v.currentTime.toFixed(1) });
		}, 700);
	}
	adtest();


	report('ready', { host: HOST, yt: ONYTHOST });
})();
