// ==============================================================================================================
// VoxelCanvas.js
// ==============================================================================================================


/// The main render loops are here to display the voxels to an HTML5 Canvas.

var VoxelCanvas = (function () {
	'use strict';
	
	const kFOV = 1.396; 				// 80 degrees (I think 90 was too distorted, 45 too narrow?).
	const kShearTableSize = 51;	    	// Should be an odd number (so zero is in the center).
	
	var _canvasWidth;
	var _canvasHeight;
	var _canvas = null;
	var _canvasBuffer = null;
	var _maximumRoll;
	var _screenDistance;
	var _near;
	var _mid;
	var _far;
	
	var _defaultViewPitch = 0;
	var _viewPitch = 0;
	var _viewRoll = 0;
	var _rollIndex;
	var _shearTables = null;
	
	var _fogBegins;	// Fog.
	var _fogLength;
	
	var _enableFog = true;
	var _pixelDouble = false;			// Off by default: the renderer is fast enough now for full horizontal resolution.
	var _enableInterpolation = true;	// On by default: smooth terrain (bases stay crisp).
	var _abCompare = true;
	
	var _pixels32 = null;		// The canvas buffer viewed as one 32-bit word per pixel.
	
	// Scratch space for packing a color (see VoxelProvider._packColor) and for _sampleInterpolated's results.
	var _packBytes = new Uint8ClampedArray (4);
	var _packWord = new Uint32Array (_packBytes.buffer);
	var _sampleElevation = 0;
	var _sampleColor = 0;
	
	// ---------------------------------------------------------------------------------------- Private Functions
	
	function _computeRollIndex (roll) {
		var halfRange = Math.floor (kShearTableSize / 2);
		var index = ((roll / _maximumRoll) * halfRange) + halfRange;
		return index|0;
	}
	
	function _initShearTable () {
		_shearTables = new Array ();
		
		var i;
		for (i = 0; i < kShearTableSize; i++) {
			var angleMultiplier = i - Math.floor (kShearTableSize / 2);						// e.g: -50 .. 0 .. 50
			var angle = angleMultiplier * _maximumRoll / Math.floor (kShearTableSize / 2);	// e.g: -0.087 .. 0 .. 0.087
			var shearArray = new Array ();
			var h;
			for (h = 0; h < _canvasWidth; h++) {
				var hDelta = h - (_canvasWidth / 2) + 0.5;
				var shear = Math.tan (angle) * hDelta;
				shearArray.push (shear);
			}
			
			_shearTables.push (shearArray);
		}
	}
	
	/// All inputs expected to be in the range of (0 to 255).
	function _blendBytes (baseByte, blendedByte, blendedWeight) {
		return ((baseByte * (0xFF - blendedWeight) + (blendedByte * blendedWeight)) >>> 8);
	}
	
	/// Bilinear interpolation of the four voxels around (x, y), like VoxelProvider.interpolatedVoxelForPositionA () but
	/// without creating arrays. Sets _sampleElevation and _sampleColor (packed pixel).
	function _sampleInterpolated (x, y) {
		var s;
		if (VoxelProvider.noInterpolationForPosition (x, y) || VoxelProvider.noInterpolationForPosition (x + 1, y) || 
				VoxelProvider.noInterpolationForPosition (x, y + 1) || VoxelProvider.noInterpolationForPosition (x + 1, y + 1)) {
			// Part of a base: draw the voxel as a block.
			s = VoxelProvider.sampleVoxel (x, y);
			_sampleElevation = s.elevation;
			_packBytes[0] = s.red;
			_packBytes[1] = s.green;
			_packBytes[2] = s.blue;
			_packBytes[3] = 0xFF;
			_sampleColor = _packWord[0];
			return;
		}
		s = VoxelProvider.sampleVoxel (x, y);
		var e00 = s.elevation, r00 = s.red, g00 = s.green, b00 = s.blue;
		s = VoxelProvider.sampleVoxel (x + 1, y);
		var e10 = s.elevation, r10 = s.red, g10 = s.green, b10 = s.blue;
		s = VoxelProvider.sampleVoxel (x, y + 1);
		var e01 = s.elevation, r01 = s.red, g01 = s.green, b01 = s.blue;
		s = VoxelProvider.sampleVoxel (x + 1, y + 1);
		var e11 = s.elevation, r11 = s.red, g11 = s.green, b11 = s.blue;
		var xFraction = x - Math.floor(x);
		var yFraction = y - Math.floor(y);
		_sampleElevation = (yFraction * ((xFraction * e11) + ((1 - xFraction) * e01))) + ((1 - yFraction) * ((xFraction * e10) + ((1 - xFraction) * e00)));
		_packBytes[0] = (yFraction * ((xFraction * r11) + ((1 - xFraction) * r01))) + ((1 - yFraction) * ((xFraction * r10) + ((1 - xFraction) * r00)));
		_packBytes[1] = (yFraction * ((xFraction * g11) + ((1 - xFraction) * g01))) + ((1 - yFraction) * ((xFraction * g10) + ((1 - xFraction) * g00)));
		_packBytes[2] = (yFraction * ((xFraction * b11) + ((1 - xFraction) * b01))) + ((1 - yFraction) * ((xFraction * b10) + ((1 - xFraction) * b00)));
		_packBytes[3] = 0xFF;
		_sampleColor = _packWord[0];
	}
	
	/// Casts one ray and fills one pixel column (two when pixel-doubling) of _pixels32.
	/// The ray is marched in three bands: near (quarter-voxel steps), mid (one-voxel steps) and far (four-voxel steps,
	/// reading the 4 x 4 mipmap, with fog). When interpolation is on it applies to the near and mid bands; by the far
	/// band a voxel is narrower than a ray column. Nothing in here creates objects, so there is no garbage to collect.
	function _drawColumn (world, columnIndex, posX, posY, posZ, stepX, stepY, stepZ, offsetV) {
		var pixels = _pixels32;
		var canvasWidth = _canvasWidth;
		var canvasHeight = _canvasHeight;
		var viewPitch = _viewPitch;
		var pixelDouble = _pixelDouble;
		var bytesPerVoxel = world.bytesPerVoxel;
		var tilePowerOf2 = world.tilePowerOf2;
		var tileBitmask = world.tileBitmask;
		var verticalScalar = world.verticalScalar;
		var rgbMask = world.rgbMask;
		var alphaUnit = world.alphaUnit;
		
		var pixelBottom = 0;
		var distZ = 0.0;
		var distance = 0.0;
		var topOfDisplay = false;
		
		var band, bandEnd, bandStep, level, levelShift, levelDimension, palette, interpolate, fog;
		var deltaX, deltaY, deltaZ;
		var column, row, cachedColumn, cachedRow, data, noInterpolation = null, flagIndex;
		var localX, localY, offset, elevation, color, pixelTop, p, pixelAddress, fogFactor, alpha;
		var fastInterpolation, rowBytes, xFraction, yFraction;
		var gray00, gray10, gray01, gray11, elevation00, elevation10, elevation01, elevation11;
		
		for (band = 0; band < 3; band++) {
			if (band === 0) {
				bandEnd = _near;
				bandStep = 0.25;
				level = 1;
			} else if (band === 1) {
				bandEnd = _mid;
				bandStep = 1.0;
				level = 1;
			} else {
				bandEnd = _far;
				bandStep = 4.0;
				level = 4;
			}
			levelShift = (level === 4) ? 2 : 0;
			levelDimension = world.tileDimension >> levelShift;
			palette = (level === 4) ? world.palette4 : world.palette1;
			interpolate = (level === 1) && _enableInterpolation;
			fog = (band === 2) && _enableFog;
			deltaX = stepX * bandStep;
			deltaY = stepY * bandStep;
			deltaZ = stepZ * bandStep;
			
			// Tile data is looked up again only when the ray crosses into a different tile.
			cachedColumn = 0x7FFFFFFF;
			cachedRow = 0x7FFFFFFF;
			data = null;
			noInterpolation = null;
			
			while (distance < bandEnd) {
				posX += deltaX;
				posY += deltaY;
				distZ += deltaZ;
				distance += bandStep;
				
				column = posX >> tilePowerOf2;
				row = posY >> tilePowerOf2;
				if ((column !== cachedColumn) || (row !== cachedRow)) {
					cachedColumn = column;
					cachedRow = row;
					data = VoxelProvider.tileDataForColumnRow (column, row, level);
					noInterpolation = interpolate ? VoxelProvider.noInterpolationForColumnRow (column, row) : null;
				}
				localX = posX & tileBitmask;
				localY = posY & tileBitmask;
				
				if (data === null) {
					// Tile not loaded (yet). Don't remember the miss, so the next sample asks again (the tile may have arrived).
					cachedColumn = 0x7FFFFFFF;
					if (interpolate) {
						_sampleInterpolated (posX, posY);
						elevation = _sampleElevation;
						color = _sampleColor;
					} else {
						// Flat black with faint grid lines.
						elevation = 0;
						color = ((localX % 16 === 0) || (localY % 16 === 0)) ? world.placeholderGridColor : world.placeholderColor;
					}
				} else if (interpolate) {
					// Bilinear blend of this voxel and its neighbors at +x, +y and +x+y. Fast path: read the four straight
					// from the tile when they are all in it; blend them unless one is part of a base (then draw a block)
					// or a dynamic (flashing) color. Anything else takes the general (slower) route through VoxelProvider.
					fastInterpolation = false;
					if ((bytesPerVoxel === 2) && (localX < tileBitmask) && (localY < tileBitmask) && (posX >= 0) && (posY >= 0)) {
						offset = ((localY * levelDimension) + localX) * 2;
						rowBytes = levelDimension * 2;
						flagIndex = (localY * levelDimension) + localX;
						if ((noInterpolation !== null) && ((noInterpolation[flagIndex] | noInterpolation[flagIndex + 1] | 
								noInterpolation[flagIndex + levelDimension] | noInterpolation[flagIndex + levelDimension + 1]) !== 0)) {
							// Part of a base: draw the voxel as a block.
							elevation = data[offset] * verticalScalar;
							color = palette[data[offset + 1]];
							fastInterpolation = true;
						} else {
							gray00 = data[offset + 1];
							gray10 = data[offset + 3];
							gray01 = data[offset + rowBytes + 1];
							gray11 = data[offset + rowBytes + 3];
							if ((gray00 < 0xFD) && (gray10 < 0xFD) && (gray01 < 0xFD) && (gray11 < 0xFD)) {
								fastInterpolation = true;
								elevation00 = data[offset] * verticalScalar;
								elevation10 = data[offset + 2] * verticalScalar;
								elevation01 = data[offset + rowBytes] * verticalScalar;
								elevation11 = data[offset + rowBytes + 2] * verticalScalar;
								xFraction = posX - (posX | 0);		// Same as Math.floor here (posX >= 0), and much faster.
								yFraction = posY - (posY | 0);
								elevation = (yFraction * ((xFraction * elevation11) + ((1 - xFraction) * elevation01))) + ((1 - yFraction) * ((xFraction * elevation10) + ((1 - xFraction) * elevation00)));
								// Gray in, gray out: round the blended byte (as ImageData would) and look up its packed color.
								_packBytes[0] = (yFraction * ((xFraction * gray11) + ((1 - xFraction) * gray01))) + ((1 - yFraction) * ((xFraction * gray10) + ((1 - xFraction) * gray00)));
								color = palette[_packBytes[0]];
							}
						}
					}
					if (!fastInterpolation) {
						_sampleInterpolated (posX, posY);
						elevation = _sampleElevation;
						color = _sampleColor;
					}
				} else {
					offset = (((localY >> levelShift) * levelDimension) + (localX >> levelShift)) * bytesPerVoxel;
					elevation = data[offset] * verticalScalar;
					if (bytesPerVoxel === 2) {
						color = palette[data[offset + 1]];
					} else {
						color = VoxelProvider.packedColorForVoxelData (data, offset, level === 1);
					}
				}
				
				// Project/scale top of voxel column to screen.
				pixelTop = ((elevation - posZ) / distZ) + offsetV + viewPitch;
				
				// Test to see if we will fill the canvas vertically. We are done casting if that is the case.
				if (pixelTop > canvasHeight) {
					pixelTop = canvasHeight;
					topOfDisplay = true;
					distance = _far;
				}
				
				if (pixelTop < pixelBottom) {
					continue;
				}
				
				if ((fog) && (distance > _fogBegins)) {
					fogFactor = (((distance - _fogBegins) * _fogLength) / 255)|0;
					if (fogFactor > 255) {
						break;
					}
					alpha = _blendBytes (0xFF, 0, fogFactor);
					color = (color & rgbMask) | (alpha * alphaUnit);
				}
				
				// Set pixels (rows are stored top-down, so walking up the screen goes back one row at a time).
				pixelAddress = columnIndex + ((canvasHeight - 1 - pixelBottom) * canvasWidth);
				for (p = pixelBottom; p < pixelTop; p++) {
					pixels[pixelAddress] = color;
					if (pixelDouble) {
						pixels[pixelAddress + 1] = color;
					}
					pixelAddress -= canvasWidth;
				}
				
				// Keep track of last pixel.
				if (pixelTop > pixelBottom) {
					pixelBottom = pixelTop|0;
				}
			}
		}
		
		if (!topOfDisplay) {
			// Clear the rest of the column to transparent so the sky shows through.
			pixelAddress = columnIndex + ((canvasHeight - 1 - pixelBottom) * canvasWidth);
			for (p = pixelBottom; p < canvasHeight; p++) {
				pixels[pixelAddress] = 0;
				if (pixelDouble) {
					pixels[pixelAddress + 1] = 0;
				}
				pixelAddress -= canvasWidth;
			}
		}
	}
	
	// ----------------------------------------------------------------------------------------- Public Functions
	
	function init (width, height, maximumRoll) {
		_canvasWidth = width;
		_canvasHeight = height;
		_maximumRoll = maximumRoll;
		_viewPitch = (_canvasHeight * 0.625)|0;		// Larger constant (must be less than 1.0) moves horizon closer to top of display (was 0.7).
		_defaultViewPitch = _viewPitch;
		_canvas = document.createElement ('canvas');
		_canvas.width = _canvasWidth;
		_canvas.height = _canvasHeight;
		var context = _canvas.getContext ('2d');
		_canvas.ctx = context;
		_canvasBuffer = context.getImageData (0, 0, _canvasWidth, _canvasHeight);
		_pixels32 = new Uint32Array (_canvasBuffer.data.buffer);
		
		_screenDistance = (_canvasWidth / 2) / Math.tan (kFOV / 2);
		setNearMidFar ((_screenDistance * 0.2)|0, (_screenDistance * 1.5)|0, (_screenDistance * 4.5)|0);
		console.log ("near: " + _near + ", mid: " + _mid + ", far: " + _far);	// BOGUS: TEMP
		_initShearTable ();
		_rollIndex = _computeRollIndex (_viewRoll);
	}
	
	function setFogColor (fogColor) {
		_fogRed = fogColor[0];
		_fogGreen = fogColor[1];
		_fogBlue = fogColor[2];
	}
	
	function render (x_pos, y_pos, z_pos, yaw) {
		VoxelProvider.bogusUpdateDynamicColors ();
		
		var world = VoxelProvider.renderInfo ();
		var yaw_sin = Math.sin (yaw);
		var yaw_cos = Math.cos (yaw);
		var hDelta, stepX, stepY, stepZ;
		var magnitude;
		var shearArray = _shearTables[_rollIndex];
		
		var step = 1;
		if (_pixelDouble) {
			step = 2;
		}
		var i;
		for (i = 0; i < _canvasWidth; i += step) {
			hDelta = i - (_canvasWidth / 2) + 0.5;
			stepX = (hDelta * yaw_cos) + (_screenDistance * yaw_sin);
			stepY = (hDelta * yaw_sin) - (_screenDistance * yaw_cos);
			magnitude = Math.sqrt ((stepX * stepX) + (stepY * stepY));
			stepX = stepX / magnitude;
			stepY = stepY / magnitude;
			stepZ = _screenDistance / magnitude;
			_drawColumn (world, i, x_pos, y_pos, z_pos, stepX, stepY, stepZ, shearArray[i]);
		}
		
		var context = _canvas.getContext ('2d');
		context.putImageData (_canvasBuffer, 0, 0);
	}
	
	function getCanvas () {
		return _canvas;
	}
	
	function getViewPitch () {
		return _viewPitch - _defaultViewPitch;
	}
	
	function setViewPitch (pitch) {
		_viewPitch = _defaultViewPitch + pitch;
	}
	
	function getViewRoll () {
		return _viewRoll;
	}
	
	function setViewRoll (roll) {
		_viewRoll = roll;
		if (_viewRoll < -_maximumRoll) {
			_viewRoll = -_maximumRoll;
		} else if (_viewRoll > _maximumRoll) {
			_viewRoll = _maximumRoll;
		}
		_rollIndex = _computeRollIndex (_viewRoll);
	}
	
	function setNearMidFar (near, mid, far) {
		_near = near;
		_mid = mid;
		_far = far;
		_fogBegins = _mid + ((_far - _mid) * 0.80)|0;
		_fogLength = _far - _fogBegins;
	}
	
	function fogEnabled () {
		return _enableFog;
	}
	
	function setFogEnabled (enable) {
		_enableFog = enable;
	}
	
	function pixelDouble () {
		return _pixelDouble;
	}
	
	function setPixelDouble (doubleIt) {
		_pixelDouble = doubleIt;
	}
	
	function interpolation () {
		return _enableInterpolation;
	}
	
	function setInterpolation (interpolate) {
		_enableInterpolation = interpolate;
	}
	
	function getABCompare () {
		return _abCompare;
	}
	
	function toggleABCompare () {
		_abCompare = !_abCompare;
	}
	
	// ------------------------------------------------------------------------------------------------- Revealed
	// Public functions and variables revealed.
	// e.g. call: VoxelCanvas.init ();
	
	return {
		init: init, 
		setFogColor: setFogColor, 
		render: render, 
		getCanvas: getCanvas, 
		getViewPitch: getViewPitch, 
		setViewPitch: setViewPitch, 
		getViewRoll: getViewRoll, 
		setViewRoll: setViewRoll, 
		setNearMidFar: setNearMidFar, 
		fogEnabled: fogEnabled, 
		setFogEnabled: setFogEnabled, 
		pixelDouble: pixelDouble, 
		setPixelDouble: setPixelDouble, 
		interpolation: interpolation, 
		setInterpolation: setInterpolation, 
		getABCompare: getABCompare,
		toggleABCompare: toggleABCompare
	};
})();
