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
 * nodes are left in the DOM.
 *
 * The ad is not seeked or paused either: the player notices both. It is
 * muted and sped up until the skip button shows, and then surf itself clicks
 * the button (surf.c clickmessage), because the player ignores, and flags,
 * clicks with isTrusted false. The player then leaves the ad by its normal
 * path and resumes the main video itself.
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

	var SKIPSEL = '.ytp-skip-ad-button, .ytp-ad-skip-button, ' +
	              '.ytp-ad-skip-button-modern';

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

	/* Set on the player only while a video ad plays; an overlay on top of
	 * the main video must not count, or the main video gets sped up. */
	var ADMARK = '#movie_player.ad-showing, #movie_player.ad-interrupting, ' +
	             '.html5-video-player.ad-showing';

	function shown(el) {
		if (!el)
			return false;
		var r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	}

	var lastpress = 0;

	/* Ask surf for a real click on the skip button. Only the top frame can:
	 * surf takes coordinates relative to the whole view. */
	function presskip() {
		var now = Date.now();
		if (window.top !== window || now - lastpress < 500)
			return;
		var els = document.querySelectorAll(SKIPSEL);
		for (var i = 0; i < els.length; i++) {
			if (!shown(els[i]))
				continue;
			var r = els[i].getBoundingClientRect();
			var x = r.left + r.width / 2, y = r.top + r.height / 2;
			/* Never click through to whatever covers the button. */
			var hit = document.elementFromPoint(x, y);
			if (!hit || !els[i].contains(hit))
				continue;
			lastpress = now;
			try {
				window.webkit.messageHandlers.ytadclick.postMessage(
					x + ' ' + y + ' ' + location.href);
			} catch (e) {
				report('play', 'click-unavailable');
				return;
			}
			stats.play++;
			report('play', 'skip');
			return;
		}
	}

	/* Overlay ads have no skip button of their own, just a close control in
	 * the corner; press it. That control is a
	 * custom element on the real player, so fire a whole pointer/mouse run
	 * plus a native click, and never press the same node twice. */
	function pressel(el, label) {
		if (el.__ytadpressed || !shown(el))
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
		/* The class observer can run this every frame. */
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

	var ADRATE = 8;
	var wasad = false;
	var adstart = 0;
	var adend = 0;          /* nonzero while a resume is being watched */
	var playingsince = 0;
	var lastnudge = 0;
	var usertook = false;   /* the user drove playback since the ad began */

	/* Real input wins over the resume, except the click we asked surf for. */
	function userinput(e) {
		if (!e.isTrusted || !(wasad || adend))
			return;
		if (e.type === 'keydown') {
			if (e.key !== ' ' && e.key !== 'k' && e.key !== 'K' &&
			    e.key !== 'MediaPlayPause')
				return;
		} else if (!e.target || !e.target.closest ||
		           !e.target.closest('.html5-video-player') ||
		           e.target.closest(SKIPSEL)) {
			return;
		}
		usertook = true;
	}
	window.addEventListener('keydown', userinput, true);
	window.addEventListener('pointerdown', userinput, true);

	/* Start playback through the player, not v.play(): the player keeps its
	 * own state and pauses an element that was started behind its back. */
	function nudge(why) {
		var mp = document.querySelector('#movie_player');
		var now = Date.now();
		if (usertook || now - lastnudge < 1000 ||
		    !mp || typeof mp.playVideo !== 'function')
			return;
		lastnudge = now;
		try { mp.playVideo(); } catch (e) {}
		report('play', why);
	}

	/* The player normally resumes by itself. Step in only if it has not
	 * after a moment, and stop once it has played for a second. */
	function watchresume(v) {
		var now = Date.now();
		if (!adend)
			return;
		if (usertook || !v || v.ended || now - adend > 10000) {
			report('play', usertook ? 'resume-user' : 'resume-giveup');
			adend = 0;
			return;
		}
		if (v.paused) {
			playingsince = 0;
			if (now - adend > 700)
				nudge('resume-nudge');
		} else if (v.readyState < 3) {
			playingsince = 0;
		} else if (!playingsince) {
			playingsince = now;
		} else if (now - playingsince > 1000) {
			report('play', 'resume-ok');
			adend = 0;
		}
	}

	function playskip() {
		var v = playvideo();

		try { pressclose(); } catch (e) {}

		if (!document.querySelector(ADMARK)) {
			if (wasad) {
				wasad = false;
				adend = Date.now();
				playingsince = 0;
				report('adend', { ms: adend - adstart });
			}
			if (v && v.__ytadrate !== undefined) {
				v.playbackRate = v.__ytadrate;
				v.muted = v.__ytadmuted;
				delete v.__ytadrate;
				delete v.__ytadmuted;
			}
			watchresume(v);
			return;
		}

		if (!wasad) {
			wasad = true;
			adstart = Date.now();
			/* Next ad of the same break: keep what the user did. */
			if (!adend)
				usertook = false;
			adend = 0;
			report('adstart', v ? { dur: v.duration, t: v.currentTime } : null);
		}
		if (v) {
			if (v.__ytadrate === undefined) {
				v.__ytadrate = v.playbackRate;
				v.__ytadmuted = v.muted;
			}
			v.muted = true;
			/* Not faster: the player checks for playhead jumps of 5s. */
			if (v.playbackRate !== ADRATE)
				v.playbackRate = ADRATE;
			if (v.paused && !v.ended && Date.now() - adstart > 700)
				nudge('ad-nudge');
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

	if (document.documentElement)
		watchplay();
	else
		document.addEventListener('DOMContentLoaded', watchplay);
	/* A timer, not animation frames: those stop while the window is hidden. */
	setInterval(function () {
		try { playskip(); } catch (e) {}
	}, 100);

	/* ?ytadtest=1 fakes an ad on the real player once it exists, so the
	 * speed-up, the mute and the skip all run against YouTube's own video element. */
	function adtest() {
		if (location.href.indexOf('ytadtest=1') === -1)
			return;
		setInterval(function () {
			var mp = document.querySelector('#movie_player');
			var v = playvideo();
			if (!mp || !v || !v.duration || document.querySelector(ADMARK))
				return;
			mp.classList.add('ad-interrupting');
			if (!document.querySelector('.ytp-ad-skip-button')) {
				var b = document.createElement('button');
				b.className = 'ytp-ad-skip-button';
				b.textContent = 'Skip ad';
				b.style.cssText = 'position:absolute;right:16px;bottom:60px;' +
					'z-index:1000;background:#222;color:#fff;padding:10px 14px;border:0';
				b.addEventListener('click', function (e) {
					report('play', 'test-skip-clicked trusted=' + e.isTrusted);
					if (!e.isTrusted)
						return;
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
