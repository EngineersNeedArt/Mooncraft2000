// ==============================================================================================================
// FPS.js
// ==============================================================================================================

/// Measures the frame rate the game loop is running at. The physics divides by fps () to turn per-second rates
/// into per-frame steps, so fps () must never report a rate far below the one the next frames will run at,
/// or the ship moves many times too far per frame.
///
/// The rate is a running average of the time between frames. A gap longer than kStallMilliseconds (the tab
/// was hidden, the window was in the background and the browser throttled it to ~1 frame a second, a
/// debugger paused it) is left out of the average: while throttled the game effectively pauses, and when it
/// comes back it carries on at the rate it had before, rather than racing through the frames it missed.

var FPS = (function () {
	'use strict';

	const kStallMilliseconds = 250;		// A frame gap longer than this is a stall, not a frame rate.
	const kSmoothing = 0.1;				// Weight of the newest frame in the running average.
	const kMinimumFPS = 10;				// Clamp, so one odd reading can never make a frame a huge step.
	const kMaximumFPS = 240;

	var _averageFrameTime = 1000 / 60;	// Milliseconds; assume 60 FPS until measured.
	var _lastStartTime = null;
	var _startTime;

	// --------------------------------------------------------------------------------------------------- Public

	/// Should be called only once.

	function init () {
		_lastStartTime = null;
	}

	/// Called when the code that executes one game-loop is begun.

	function startFrame () {
		_startTime = window.performance.now ();
		if (_lastStartTime !== null) {
			var delta = _startTime - _lastStartTime;
			if ((delta > 0) && (delta < kStallMilliseconds)) {
				_averageFrameTime += (delta - _averageFrameTime) * kSmoothing;
			}
		}
		_lastStartTime = _startTime;
		return _startTime;
	}

	/// Called when the code that executes one game-loop is complete. Returns the time in milliseconds
	/// required for the one frame. This is not the same as FPS since the actual canvas rendering is
	/// likely clamped to 1/60 second. This does allow you to observe the effect of changes to your code
	/// on the time to *prepare* one frame.

	function endFrame () {
		return window.performance.now () - _startTime;
	}

	/// Returns current frames-per-second (a running average, clamped to a sane range).

	function fps () {
		var rate = 1000 / _averageFrameTime;
		return Math.min (kMaximumFPS, Math.max (kMinimumFPS, rate));
	}

	// ------------------------------------------------------------------------------------------------- Revealed
	// Public functions and variables revealed.
	// e.g. call: FPS.startFrame ();

	return {
		init: init,
		startFrame: startFrame,
		endFrame: endFrame,
		fps: fps
	};
})();
