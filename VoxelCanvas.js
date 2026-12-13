// ==============================================================================================================
// VoxelCanvas.js
// ==============================================================================================================


/// The main render loops are here to display the voxels to an HTML5 Canvas.

var VoxelCanvas = (function () {
	'use strict';
	
	const kFOV = 1.396; 				// 80 degrees (I think 90 was too distorted, 45 too narrow?).
	const kShearTableSize = 51;	    	// Should be an odd number (so zero is in the center).
	
	// Continuous stepping (the "A" renderer): the ray's step grows with distance, step = distance * stepFactor / screen
	// distance, so it stays a roughly constant size on screen. A step factor of 1 would be one pixel's width; larger is
	// faster and coarser. The step never drops below kMinimumStep voxels.
	const kMinimumStep = 0.25;
	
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
	var _stepFactor = 3.0;		// See kMinimumStep above.
	var _fadeStart = 0.5;		// Where, within each level's fade range, blending into the next level begins (0..1, 0 = widest).
	var _abCompare = true;		// true: continuous-step renderer ("A"); false: original three-band renderer ("B"). Key 0.
	
	var _pixels32 = null;		// The canvas buffer viewed as one 32-bit word per pixel.
	
	// Scratch space for packing a color (see VoxelProvider._packColor) and for _sampleInterpolated's results.
	var _packBytes = new Uint8ClampedArray (4);
	var _packWord = new Uint32Array (_packBytes.buffer);
	var _sampleElevation = 0;
	var _sampleColor = 0;
	
	// Continuous stepping state. Level 0 reads full voxels, level 1 the 4 x 4 mipmap, level 2 the 16 x 16 mipmap.
	// Each level remembers the last tile it read (reset every frame, since bases can be painted between frames).
	var _cacheTileColumn = new Int32Array (3);
	var _cacheTileRow = new Int32Array (3);
	var _cacheData = [null, null, null];
	var _cacheFlags = [null, null, null];
	// The general (edge-case) path has its own cache with two tiles per level, since cells along a tile edge need
	// neighbors from two tiles at once. Entry for level L, slot S is at index (L * 2) + S.
	var _edgeTileColumn = new Int32Array (6);
	var _edgeTileRow = new Int32Array (6);
	var _edgeData = [null, null, null, null, null, null];
	var _edgeFlags = [null, null, null, null, null, null];
	var _edgeNextSlot = new Uint8Array (3);
	var _edgeFoundFlags = null;		// Set by _edgeTileData.
	var _unpackWord = new Uint32Array (1);
	var _unpackBytes = new Uint8Array (_unpackWord.buffer);
	var _cellElevation = 0, _cellRed = 0, _cellGreen = 0, _cellBlue = 0, _cellFlagged = false, _cellDynamic = false;	// Set by _fetchCell.
	var _levelElevation = 0, _levelRed = 0, _levelGreen = 0, _levelBlue = 0;					// Set by _sampleLevel.
	var _rayStepX = 0, _rayStepY = 0, _rayStep = 0;		// The ray's direction and current step, for _sampleLevel's light check.
	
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
	
	/// Voxel bytes of the tile (at mipmap 'level' 0, 1 or 2) holding the given tile column and row, or null if not loaded.
	/// Also leaves that tile's don't-interpolate flags (or null) in _cacheFlags[level].
	function _levelTileData (level, tileColumn, tileRow) {
		if ((tileColumn !== _cacheTileColumn[level]) || (tileRow !== _cacheTileRow[level])) {
			var factor = (level === 0) ? 1 : ((level === 1) ? 4 : 16);
			var data = VoxelProvider.tileDataForColumnRow (tileColumn, tileRow, factor);
			_cacheData[level] = data;
			_cacheFlags[level] = (data === null) ? null : VoxelProvider.noInterpolationForColumnRow (tileColumn, tileRow, factor);
			if (data === null) {
				_cacheTileColumn[level] = 0x7FFFFFFF;	// Don't remember a miss: the tile may arrive.
			} else {
				_cacheTileColumn[level] = tileColumn;
				_cacheTileRow[level] = tileRow;
			}
		}
		return _cacheData[level];
	}
	
	/// Like _levelTileData, for the general path: remembers two tiles per level. Leaves the tile's flags in _edgeFoundFlags.
	function _edgeTileData (level, tileColumn, tileRow) {
		var entry = level * 2;
		if ((tileColumn !== _edgeTileColumn[entry]) || (tileRow !== _edgeTileRow[entry])) {
			entry += 1;
			if ((tileColumn !== _edgeTileColumn[entry]) || (tileRow !== _edgeTileRow[entry])) {
				entry = (level * 2) + _edgeNextSlot[level];
				_edgeNextSlot[level] = 1 - _edgeNextSlot[level];
				var factor = (level === 0) ? 1 : ((level === 1) ? 4 : 16);
				var data = VoxelProvider.tileDataForColumnRow (tileColumn, tileRow, factor);
				_edgeData[entry] = data;
				_edgeFlags[entry] = (data === null) ? null : VoxelProvider.noInterpolationForColumnRow (tileColumn, tileRow, factor);
				_edgeTileColumn[entry] = (data === null) ? 0x7FFFFFFF : tileColumn;	// Don't remember a miss.
				_edgeTileRow[entry] = tileRow;
			}
		}
		_edgeFoundFlags = _edgeFlags[entry];
		return _edgeData[entry];
	}
	
	/// One cell of mipmap 'level' at global cell coordinates (cellX, cellY), from any tile. The general (slower) route.
	/// Sets _cellElevation, _cellRed/Green/Blue and _cellFlagged.
	function _fetchCell (world, level, cellX, cellY) {
		var shift = level * 2;
		var cellBits = world.tilePowerOf2 - shift;
		var dimension = world.tileDimension >> shift;
		var data = _edgeTileData (level, cellX >> cellBits, cellY >> cellBits);
		if (data === null) {
			_cellElevation = 0;
			_cellRed = 0;
			_cellGreen = 0;
			_cellBlue = 0;
			_cellFlagged = false;
			_cellDynamic = false;
			return;
		}
		var localX = cellX & (dimension - 1);
		var localY = cellY & (dimension - 1);
		var index = (localY * dimension) + localX;
		var offset = index * world.bytesPerVoxel;
		var flags = _edgeFoundFlags;
		_cellElevation = data[offset] * world.verticalScalar;
		_cellFlagged = (flags !== null) && (flags[index] !== 0);
		if (world.bytesPerVoxel === 2) {
			_cellDynamic = data[offset + 1] >= 0xFD;
			_unpackWord[0] = (level === 0) ? world.palette1[data[offset + 1]] : world.palette4[data[offset + 1]];
		} else {
			_cellDynamic = (data[offset + 1] === 0xFF) || (data[offset + 2] === 0xFF);
			_unpackWord[0] = VoxelProvider.packedColorForVoxelData (data, offset, level === 0);
		}
		_cellRed = _unpackBytes[0];
		_cellGreen = _unpackBytes[1];
		_cellBlue = _unpackBytes[2];
	}
	
	/// Samples mipmap 'level' at voxel position (x, y): the cell under it, or (interpolating) a bilinear blend of the four
	/// cells around it. Cells that are part of a base are never blended. Sets _levelElevation and _levelRed/Green/Blue.
	function _sampleLevel (world, level, x, y, interpolate) {
		var shift = level * 2;
		var cellX, cellY;
		
		if (interpolate) {
			// Mipmap cell centers sit at voxel position (cell * factor) + (factor - 1) / 2.
			var factor = 1 << shift;
			var gridX = (x - ((factor - 1) * 0.5)) / factor;
			var gridY = (y - ((factor - 1) * 0.5)) / factor;
			cellX = gridX | 0;
			if (cellX > gridX) {
				cellX -= 1;			// Floor for negatives (Math.floor is slow here).
			}
			cellY = gridY | 0;
			if (cellY > gridY) {
				cellY -= 1;
			}
			var xFraction = gridX - cellX;
			var yFraction = gridY - cellY;
			var dimension = world.tileDimension >> shift;
			var cellBits = world.tilePowerOf2 - shift;
			var data = _levelTileData (level, cellX >> cellBits, cellY >> cellBits);
			var localX = cellX & (dimension - 1);
			var localY = cellY & (dimension - 1);
			var flagged = false;
			
			// Fast path: all four cells in this tile, gray format.
			if ((data !== null) && (world.bytesPerVoxel === 2) && (localX < dimension - 1) && (localY < dimension - 1)) {
				var index = (localY * dimension) + localX;
				var flags = _cacheFlags[level];
				if ((flags !== null) && ((flags[index] | flags[index + 1] | flags[index + dimension] | flags[index + dimension + 1]) !== 0)) {
					flagged = true;
				} else {
					var offset = index * 2;
					var rowBytes = dimension * 2;
					var gray00 = data[offset + 1];
					var gray10 = data[offset + 3];
					var gray01 = data[offset + rowBytes + 1];
					var gray11 = data[offset + rowBytes + 3];
					if ((gray00 < 0xFD) && (gray10 < 0xFD) && (gray01 < 0xFD) && (gray11 < 0xFD)) {
						var verticalScalar = world.verticalScalar;
						_levelElevation = (yFraction * ((xFraction * data[offset + rowBytes + 2] * verticalScalar) + ((1 - xFraction) * data[offset + rowBytes] * verticalScalar))) + 
								((1 - yFraction) * ((xFraction * data[offset + 2] * verticalScalar) + ((1 - xFraction) * data[offset] * verticalScalar)));
						_levelRed = (yFraction * ((xFraction * gray11) + ((1 - xFraction) * gray01))) + ((1 - yFraction) * ((xFraction * gray10) + ((1 - xFraction) * gray00)));
						_levelGreen = _levelRed;
						_levelBlue = _levelRed;
						return;
					}
				}
			}
			
			// General path: fetch the four cells one by one (tile edges, dynamic colors, unloaded tiles).
			if (!flagged) {
				_fetchCell (world, level, cellX, cellY);
				var e00 = _cellElevation, r00 = _cellRed, g00 = _cellGreen, b00 = _cellBlue, f00 = _cellFlagged;
				_fetchCell (world, level, cellX + 1, cellY);
				var e10 = _cellElevation, r10 = _cellRed, g10 = _cellGreen, b10 = _cellBlue, f10 = _cellFlagged;
				_fetchCell (world, level, cellX, cellY + 1);
				var e01 = _cellElevation, r01 = _cellRed, g01 = _cellGreen, b01 = _cellBlue, f01 = _cellFlagged;
				_fetchCell (world, level, cellX + 1, cellY + 1);
				var e11 = _cellElevation, r11 = _cellRed, g11 = _cellGreen, b11 = _cellBlue, f11 = _cellFlagged;
				if (!(f00 || f10 || f01 || f11)) {
					_levelElevation = (yFraction * ((xFraction * e11) + ((1 - xFraction) * e01))) + ((1 - yFraction) * ((xFraction * e10) + ((1 - xFraction) * e00)));
					_levelRed = (yFraction * ((xFraction * r11) + ((1 - xFraction) * r01))) + ((1 - yFraction) * ((xFraction * r10) + ((1 - xFraction) * r00)));
					_levelGreen = (yFraction * ((xFraction * g11) + ((1 - xFraction) * g01))) + ((1 - yFraction) * ((xFraction * g10) + ((1 - xFraction) * g00)));
					_levelBlue = (yFraction * ((xFraction * b11) + ((1 - xFraction) * b01))) + ((1 - yFraction) * ((xFraction * b10) + ((1 - xFraction) * b00)));
					return;
				}
			}
		}
		
		// Not interpolating, or part of a base: the cell under (x, y), as a block.
		_fetchCell (world, level, x >> shift, y >> shift);
		_levelElevation = _cellElevation;
		_levelRed = _cellRed;
		_levelGreen = _cellGreen;
		_levelBlue = _cellBlue;
		
		// A base cell in a mipmap: if the ray passed over one of the base's lights since the last sample (checked a voxel
		// at a time, as if the ray stepped one voxel), show the light, at its true size. Far away, rays hit a light only
		// now and then, so distant lights sparkle.
		if ((level > 0) && (_cellFlagged)) {
			var back;
			for (back = 0; back <= _rayStep; back += 1) {
				_fetchCell (world, 0, (x - (_rayStepX * back)) | 0, (y - (_rayStepY * back)) | 0);
				if (_cellDynamic) {
					_levelRed = _cellRed;
					_levelGreen = _cellGreen;
					_levelBlue = _cellBlue;
					break;
				}
			}
		}
	}
	
	/// The "A" renderer: casts one ray with a step that grows continuously with distance, reading full voxels up close,
	/// then the 4 x 4 and 16 x 16 mipmaps as the step grows (fading from one level to the next when interpolating, so
	/// there is no visible seam). Fills one pixel column (two when pixel-doubling) of _pixels32.
	function _drawColumnContinuous (world, columnIndex, posX, posY, posZ, stepX, stepY, stepZ, offsetV) {
		var pixels = _pixels32;
		var canvasWidth = _canvasWidth;
		var canvasHeight = _canvasHeight;
		var viewPitch = _viewPitch;
		var pixelDouble = _pixelDouble;
		var interpolate = _enableInterpolation;
		var stepScale = _stepFactor / _screenDistance;
		var fadeStart = _fadeStart;
		var fadeScale = 1 / (1 - fadeStart);
		var far = _far;
		var rgbMask = world.rgbMask;
		var alphaUnit = world.alphaUnit;
		
		var pixelBottom = 0;
		var distZ = 0.0;
		var distance = 0.0;
		var topOfDisplay = false;
		var step, level, blend, elevation, red, green, blue, color, pixelTop, p, pixelAddress, fogFactor, alpha;
		var tileDimension = world.tileDimension;
		var tilePowerOf2 = world.tilePowerOf2;
		var bytesPerVoxel = world.bytesPerVoxel;
		var verticalScalar = world.verticalScalar;
		var palette1 = world.palette1;
		var palette4 = world.palette4;
		var cacheTileColumn = _cacheTileColumn;
		var cacheTileRow = _cacheTileRow;
		var cacheData = _cacheData;
		var cacheFlags = _cacheFlags;
		var pass, sampleLevel, shift, dimension, cellBits, factor, gridX = 0, gridY = 0, cellX, cellY, tileColumn, tileRow;
		var data, flags, sampled, localX, localY, index, offset, rowBytes, xFraction, yFraction;
		var gray00, gray10, gray01, gray11, sampleElevation, sampleRed, sampleGreen, sampleBlue;
		
		while (distance < far) {
			step = distance * stepScale;
			if (step < kMinimumStep) {
				step = kMinimumStep;
			}
			posX += stepX * step;
			posY += stepY * step;
			distZ += stepZ * step;
			distance += step;
			
			// Pick the mipmap level from the step: full voxels while steps are about a voxel or less, then 4 x 4,
			// then 16 x 16. When interpolating, fade between levels across a range of steps instead of switching.
			blend = 0;
			if (interpolate) {
				if (step <= 1) {
					level = 0;
				} else if (step < 2) {
					level = 0;
					blend = step - 1;
				} else if (step <= 4) {
					level = 1;
				} else if (step < 8) {
					level = 1;
					blend = (step - 4) * 0.25;
				} else {
					level = 2;
				}
				if (blend > 0) {
					blend = (blend <= fadeStart) ? 0 : ((blend - fadeStart) * fadeScale);
				}
			} else {
				level = (step < 1.5) ? 0 : ((step < 6) ? 1 : 2);
			}
			
			// Sample the level (and, when fading, the next level too). The common case is handled right here;
			// tile edges, dynamic colors, bases and unloaded tiles go through _sampleLevel ().
			for (pass = 0; pass < 2; pass++) {
				if ((pass === 1) && (blend === 0)) {
					break;
				}
				sampleLevel = level + pass;
				shift = sampleLevel * 2;
				dimension = tileDimension >> shift;
				cellBits = tilePowerOf2 - shift;
				if (interpolate) {
					factor = 1 << shift;
					gridX = (posX - ((factor - 1) * 0.5)) / factor;		// Mipmap cell centers are offset by half a cell.
					gridY = (posY - ((factor - 1) * 0.5)) / factor;
					cellX = gridX | 0;
					if (cellX > gridX) {
						cellX -= 1;			// Floor for negatives (Math.floor is slow here).
					}
					cellY = gridY | 0;
					if (cellY > gridY) {
						cellY -= 1;
					}
				} else {
					cellX = posX >> shift;
					cellY = posY >> shift;
				}
				tileColumn = cellX >> cellBits;
				tileRow = cellY >> cellBits;
				if ((tileColumn !== cacheTileColumn[sampleLevel]) || (tileRow !== cacheTileRow[sampleLevel])) {
					_levelTileData (sampleLevel, tileColumn, tileRow);
				}
				data = cacheData[sampleLevel];
				sampled = false;
				
				if ((data !== null) && (bytesPerVoxel === 2)) {
					localX = cellX & (dimension - 1);
					localY = cellY & (dimension - 1);
					index = (localY * dimension) + localX;
					offset = index * 2;
					flags = cacheFlags[sampleLevel];
					if ((!interpolate) && ((sampleLevel === 0) || (flags === null) || (flags[index] === 0))) {
						sampleElevation = data[offset] * verticalScalar;
						gray00 = data[offset + 1];
						if (gray00 < 0xFD) {
							sampleRed = gray00;
							sampleGreen = gray00;
							sampleBlue = gray00;
						} else {
							_unpackWord[0] = (sampleLevel === 0) ? palette1[gray00] : palette4[gray00];
							sampleRed = _unpackBytes[0];
							sampleGreen = _unpackBytes[1];
							sampleBlue = _unpackBytes[2];
						}
						sampled = true;
					} else if ((interpolate) && (localX < dimension - 1) && (localY < dimension - 1)) {
						if ((flags === null) || ((flags[index] | flags[index + 1] | flags[index + dimension] | flags[index + dimension + 1]) === 0)) {
							rowBytes = dimension * 2;
							gray00 = data[offset + 1];
							gray10 = data[offset + 3];
							gray01 = data[offset + rowBytes + 1];
							gray11 = data[offset + rowBytes + 3];
							if ((gray00 < 0xFD) && (gray10 < 0xFD) && (gray01 < 0xFD) && (gray11 < 0xFD)) {
								xFraction = gridX - cellX;
								yFraction = gridY - cellY;
								sampleElevation = ((yFraction * ((xFraction * data[offset + rowBytes + 2]) + ((1 - xFraction) * data[offset + rowBytes]))) + 
										((1 - yFraction) * ((xFraction * data[offset + 2]) + ((1 - xFraction) * data[offset])))) * verticalScalar;
								sampleRed = (yFraction * ((xFraction * gray11) + ((1 - xFraction) * gray01))) + ((1 - yFraction) * ((xFraction * gray10) + ((1 - xFraction) * gray00)));
								sampleGreen = sampleRed;
								sampleBlue = sampleRed;
								sampled = true;
							}
						}
					}
				}
				
				if (!sampled) {
					_rayStepX = stepX;
					_rayStepY = stepY;
					_rayStep = step;
					_sampleLevel (world, sampleLevel, posX, posY, interpolate);
					sampleElevation = _levelElevation;
					sampleRed = _levelRed;
					sampleGreen = _levelGreen;
					sampleBlue = _levelBlue;
				}
				
				if (pass === 0) {
					elevation = sampleElevation;
					red = sampleRed;
					green = sampleGreen;
					blue = sampleBlue;
				} else {
					elevation += (sampleElevation - elevation) * blend;
					red += (sampleRed - red) * blend;
					green += (sampleGreen - green) * blend;
					blue += (sampleBlue - blue) * blend;
				}
			}
			
			// Project/scale top of voxel column to screen.
			pixelTop = ((elevation - posZ) / distZ) + offsetV + viewPitch;
			
			// Test to see if we will fill the canvas vertically. We are done casting if that is the case.
			if (pixelTop > canvasHeight) {
				pixelTop = canvasHeight;
				topOfDisplay = true;
				distance = far;
			}
			
			if (pixelTop < pixelBottom) {
				continue;
			}
			
			_packBytes[0] = red;
			_packBytes[1] = green;
			_packBytes[2] = blue;
			_packBytes[3] = 0xFF;
			color = _packWord[0];
			
			if ((_enableFog) && (distance > _fogBegins)) {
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
		_cacheTileColumn.fill (0x7FFFFFFF);		// Forget last frame's tiles (bases may have been painted since).
		_edgeTileColumn.fill (0x7FFFFFFF);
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
			if (_abCompare) {
				_drawColumnContinuous (world, i, x_pos, y_pos, z_pos, stepX, stepY, stepZ, shearArray[i]);
			} else {
				_drawColumn (world, i, x_pos, y_pos, z_pos, stepX, stepY, stepZ, shearArray[i]);
			}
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
	
	/// For tuning the continuous-step renderer: see kMinimumStep and _fadeStart.
	function setStepFactor (factor) {
		_stepFactor = factor;
	}
	
	function setFadeStart (start) {
		_fadeStart = Math.min (Math.max (start, 0), 0.95);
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
		setStepFactor: setStepFactor, 
		setFadeStart: setFadeStart, 
		getABCompare: getABCompare,
		toggleABCompare: toggleABCompare
	};
})();
