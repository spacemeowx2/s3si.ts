package main

import "errors"

// Offline QR encoder (byte mode, EC level M, versions 1-10), ported from the
// TypeScript encoder the LAN companion card used before the native UI. The
// scan URL is http://192.168.x.x:8765/companion?t=XXXXXXXX, far below the 213
// bytes version 10 holds at level M, and it must render with no network and no
// QR service.
const (
	qrMaxVersion       = 10
	qrCountBitsSmall   = 8
	qrCountBitsLarge   = 16
	qrFinderQuietZone  = 4
	qrErrorCorrectionM = 0
)

type qrBlockSpec struct {
	ec     int
	groups [][2]int
}

// qrMBlocks is the EC level M block layout per version (ISO/IEC 18004 Table 9).
var qrMBlocks = map[int]qrBlockSpec{
	1:  {ec: 10, groups: [][2]int{{1, 16}}},
	2:  {ec: 16, groups: [][2]int{{1, 28}}},
	3:  {ec: 26, groups: [][2]int{{1, 44}}},
	4:  {ec: 18, groups: [][2]int{{2, 32}}},
	5:  {ec: 24, groups: [][2]int{{2, 43}}},
	6:  {ec: 16, groups: [][2]int{{4, 27}}},
	7:  {ec: 18, groups: [][2]int{{4, 31}}},
	8:  {ec: 22, groups: [][2]int{{2, 38}, {2, 39}}},
	9:  {ec: 22, groups: [][2]int{{3, 36}, {2, 37}}},
	10: {ec: 26, groups: [][2]int{{4, 43}, {1, 44}}},
}

var qrAlignment = map[int][]int{
	1:  {},
	2:  {6, 18},
	3:  {6, 22},
	4:  {6, 26},
	5:  {6, 30},
	6:  {6, 34},
	7:  {6, 22, 38},
	8:  {6, 24, 42},
	9:  {6, 26, 46},
	10: {6, 28, 50},
}

var qrExp [512]byte
var qrLog [256]byte

func init() {
	value := 1
	for i := 0; i < 255; i++ {
		qrExp[i] = byte(value)
		qrLog[byte(value)] = byte(i)
		value <<= 1
		if value&0x100 != 0 {
			value ^= 0x11d
		}
	}
	for i := 255; i < 512; i++ {
		qrExp[i] = qrExp[i-255]
	}
}

func qrGFMul(a, b byte) byte {
	if a == 0 || b == 0 {
		return 0
	}
	return qrExp[int(qrLog[a])+int(qrLog[b])]
}

func qrRSGenerator(degree int) []byte {
	poly := []byte{1}
	for i := 0; i < degree; i++ {
		next := make([]byte, len(poly)+1)
		for j, value := range poly {
			next[j] ^= value
			next[j+1] ^= qrGFMul(value, qrExp[i])
		}
		poly = next
	}
	return poly
}

func qrRSRemainder(data []byte, degree int) []byte {
	gen := qrRSGenerator(degree)
	remainder := make([]byte, degree)
	for _, value := range data {
		factor := value ^ remainder[0]
		copy(remainder, remainder[1:])
		remainder[degree-1] = 0
		for i := 0; i < degree; i++ {
			remainder[i] ^= qrGFMul(gen[i+1], factor)
		}
	}
	return remainder
}

type qrBitBuffer struct {
	bits []int
}

func (b *qrBitBuffer) push(value, length int) {
	for i := length - 1; i >= 0; i-- {
		b.bits = append(b.bits, (value>>i)&1)
	}
}

func qrSpec(version int) qrBlockSpec {
	spec, ok := qrMBlocks[version]
	if !ok {
		panic("qr: unsupported version")
	}
	return spec
}

func qrDataCodewordCount(version int) int {
	spec := qrSpec(version)
	total := 0
	for _, group := range spec.groups {
		total += group[0] * group[1]
	}
	return total
}

func qrChooseVersion(byteLength int) (int, error) {
	for version := 1; version <= qrMaxVersion; version++ {
		countBits := qrCountBitsSmall
		if version >= 10 {
			countBits = qrCountBitsLarge
		}
		needed := 4 + countBits + byteLength*8
		if needed <= qrDataCodewordCount(version)*8 {
			return version, nil
		}
	}
	return 0, errors.New("qr: payload too large")
}

func qrBuildCodewords(data []byte, version int) []byte {
	capacity := qrDataCodewordCount(version)
	countBits := qrCountBitsSmall
	if version >= 10 {
		countBits = qrCountBitsLarge
	}
	buffer := &qrBitBuffer{}
	buffer.push(0b0100, 4) // byte mode
	buffer.push(len(data), countBits)
	for _, value := range data {
		buffer.push(int(value), 8)
	}
	capacityBits := capacity * 8
	terminator := 4
	if capacityBits-len(buffer.bits) < terminator {
		terminator = capacityBits - len(buffer.bits)
	}
	buffer.push(0, terminator)
	for len(buffer.bits)%8 != 0 {
		buffer.bits = append(buffer.bits, 0)
	}

	words := make([]byte, capacity)
	for i := 0; i < len(buffer.bits); i += 8 {
		var value byte
		for j := 0; j < 8; j++ {
			value = value<<1 | byte(buffer.bits[i+j])
		}
		words[i/8] = value
	}
	pads := [2]byte{0xec, 0x11}
	for i, p := len(buffer.bits)/8, 0; i < capacity; i, p = i+1, p+1 {
		words[i] = pads[p%2]
	}

	spec := qrSpec(version)
	blocks := make([][]byte, 0, 4)
	offset := 0
	for _, group := range spec.groups {
		for i := 0; i < group[0]; i++ {
			blocks = append(blocks, append([]byte(nil), words[offset:offset+group[1]]...))
			offset += group[1]
		}
	}
	ecc := make([][]byte, len(blocks))
	for i, block := range blocks {
		ecc[i] = qrRSRemainder(block, spec.ec)
	}

	maxData := 0
	for _, block := range blocks {
		if len(block) > maxData {
			maxData = len(block)
		}
	}
	out := make([]byte, 0, capacity+len(blocks)*spec.ec)
	for i := 0; i < maxData; i++ {
		for _, block := range blocks {
			if i < len(block) {
				out = append(out, block[i])
			}
		}
	}
	for i := 0; i < spec.ec; i++ {
		for _, block := range ecc {
			out = append(out, block[i])
		}
	}
	return out
}

// qrGrid uses -1 for a cell no pattern reserved yet, as the TS null did.
func qrMakeGrid(size int) [][]int8 {
	grid := make([][]int8, size)
	for i := range grid {
		grid[i] = make([]int8, size)
		for j := range grid[i] {
			grid[i][j] = -1
		}
	}
	return grid
}

func qrDrawFinder(grid [][]int8, row, col int) {
	size := len(grid)
	for dy := -4; dy <= 4; dy++ {
		for dx := -4; dx <= 4; dx++ {
			r, c := row+dy, col+dx
			if r < 0 || c < 0 || r >= size || c >= size {
				continue
			}
			distance := max(absInt(dy), absInt(dx))
			if distance == 2 || distance == 4 {
				grid[r][c] = 0
			} else {
				grid[r][c] = 1
			}
		}
	}
}

func qrDrawAlignment(grid [][]int8, row, col int) {
	for dy := -2; dy <= 2; dy++ {
		for dx := -2; dx <= 2; dx++ {
			distance := max(absInt(dy), absInt(dx))
			if distance != 1 {
				grid[row+dy][col+dx] = 1
			} else {
				grid[row+dy][col+dx] = 0
			}
		}
	}
}

func qrReserveFormat(grid [][]int8, size int) {
	set := func(r, c int) {
		if grid[r][c] == -1 {
			grid[r][c] = 0
		}
	}
	for i := 0; i < 9; i++ {
		set(8, i)
		set(i, 8)
	}
	for i := 0; i < 8; i++ {
		set(8, size-1-i)
		set(size-1-i, 8)
	}
	grid[size-8][8] = 1
}

func qrDrawFormatBits(grid [][]int8, size, mask int) {
	data := mask
	rem := data
	for i := 0; i < 10; i++ {
		rem = (rem << 1) ^ ((rem >> 9) * 0x537)
	}
	bits := ((data << 10) | rem) ^ 0x5412
	bit := func(index int) int8 {
		if (bits>>index)&1 == 1 {
			return 1
		}
		return 0
	}
	for i := 0; i <= 5; i++ {
		grid[i][8] = bit(i)
	}
	grid[7][8] = bit(6)
	grid[8][8] = bit(7)
	grid[8][7] = bit(8)
	for i := 9; i < 15; i++ {
		grid[8][14-i] = bit(i)
	}
	for i := 0; i < 8; i++ {
		grid[8][size-1-i] = bit(i)
	}
	for i := 8; i < 15; i++ {
		grid[size-15+i][8] = bit(i)
	}
	grid[size-8][8] = 1
}

func qrDrawVersionBits(grid [][]int8, size, version int) {
	if version < 7 {
		return
	}
	rem := version
	for i := 0; i < 12; i++ {
		rem = (rem << 1) ^ ((rem >> 11) * 0x1f25)
	}
	bits := (version << 12) | rem
	for i := 0; i < 18; i++ {
		value := int8(0)
		if (bits>>i)&1 == 1 {
			value = 1
		}
		a := size - 11 + (i % 3)
		b := i / 3
		grid[a][b] = value
		grid[b][a] = value
	}
}

func qrPlaceData(grid [][]int8, size int, codewords []byte) {
	bits := make([]int, 0, len(codewords)*8)
	for _, word := range codewords {
		for i := 7; i >= 0; i-- {
			bits = append(bits, int((word>>i)&1))
		}
	}
	index := 0
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for vertical := 0; vertical < size; vertical++ {
			for offset := 0; offset < 2; offset++ {
				col := right - offset
				upward := ((right + 1) & 2) == 0
				row := vertical
				if upward {
					row = size - 1 - vertical
				}
				if grid[row][col] != -1 {
					continue
				}
				if index < len(bits) {
					grid[row][col] = int8(bits[index])
				} else {
					grid[row][col] = 0
				}
				index++
			}
		}
	}
}

type qrMaskFunc func(row, col int) bool

var qrMasks = [8]qrMaskFunc{
	func(r, c int) bool { return (r+c)%2 == 0 },
	func(r, _ int) bool { return r%2 == 0 },
	func(_, c int) bool { return c%3 == 0 },
	func(r, c int) bool { return (r+c)%3 == 0 },
	func(r, c int) bool { return (r/2+c/3)%2 == 0 },
	func(r, c int) bool { return (r*c)%2+(r*c)%3 == 0 },
	func(r, c int) bool { return ((r*c)%2+(r*c)%3)%2 == 0 },
	func(r, c int) bool { return ((r+c)%2+(r*c)%3)%2 == 0 },
}

func qrApplyMask(grid [][]int8, isFunction [][]bool, size, mask int) [][]bool {
	out := make([][]bool, size)
	for row := 0; row < size; row++ {
		out[row] = make([]bool, size)
		for col := 0; col < size; col++ {
			base := grid[row][col] == 1
			flip := !isFunction[row][col] && qrMasks[mask](row, col)
			out[row][col] = base != flip
		}
	}
	return out
}

func qrPenalty(modules [][]bool, size int) int {
	score := 0
	// Rule 1: runs of five or more same-colour modules.
	for i := 0; i < size; i++ {
		rowRun, colRun := 1, 1
		for j := 1; j < size; j++ {
			if modules[i][j] == modules[i][j-1] {
				rowRun++
			} else {
				if rowRun >= 5 {
					score += 3 + (rowRun - 5)
				}
				rowRun = 1
			}
			if modules[j][i] == modules[j-1][i] {
				colRun++
			} else {
				if colRun >= 5 {
					score += 3 + (colRun - 5)
				}
				colRun = 1
			}
		}
		if rowRun >= 5 {
			score += 3 + (rowRun - 5)
		}
		if colRun >= 5 {
			score += 3 + (colRun - 5)
		}
	}
	// Rule 2: 2x2 blocks of one colour.
	for row := 0; row < size-1; row++ {
		for col := 0; col < size-1; col++ {
			value := modules[row][col]
			if modules[row][col+1] == value && modules[row+1][col] == value && modules[row+1][col+1] == value {
				score += 3
			}
		}
	}
	// Rule 3: finder-like 1:1:3:1:1 patterns with four light modules.
	patternA := []bool{true, false, true, true, true, false, true, false, false, false, false}
	patternB := []bool{false, false, false, false, true, false, true, true, true, false, true}
	matches := func(line []bool, start int, pattern []bool) bool {
		for k, want := range pattern {
			if line[start+k] != want {
				return false
			}
		}
		return true
	}
	for row := 0; row < size; row++ {
		for col := 0; col+11 <= size; col++ {
			if matches(modules[row], col, patternA) || matches(modules[row], col, patternB) {
				score += 40
			}
		}
	}
	for col := 0; col < size; col++ {
		line := make([]bool, size)
		for row := range modules {
			line[row] = modules[row][col]
		}
		for row := 0; row+11 <= size; row++ {
			if matches(line, row, patternA) || matches(line, row, patternB) {
				score += 40
			}
		}
	}
	// Rule 4: dark/light balance.
	dark := 0
	for _, line := range modules {
		for _, value := range line {
			if value {
				dark++
			}
		}
	}
	percent := float64(dark*100) / float64(size*size)
	score += int(absFloat(percent-50)/5) * 10
	return score
}

// qrEncode renders text as modules; true means a dark module.
func qrEncode(text string) ([][]bool, error) {
	return qrEncodeWithMask(text, -1)
}

// qrEncodeWithMask forces a mask when mask >= 0, for tests.
func qrEncodeWithMask(text string, mask int) ([][]bool, error) {
	bytes := []byte(text)
	version, err := qrChooseVersion(len(bytes))
	if err != nil {
		return nil, err
	}
	size := version*4 + 17
	grid := qrMakeGrid(size)

	for i := 0; i < size; i++ {
		on := int8(0)
		if i%2 == 0 {
			on = 1
		}
		grid[6][i] = on
		grid[i][6] = on
	}
	qrDrawFinder(grid, 3, 3)
	qrDrawFinder(grid, 3, size-4)
	qrDrawFinder(grid, size-4, 3)

	positions := qrAlignment[version]
	last := len(positions) - 1
	for i := range positions {
		for j := range positions {
			if (i == 0 && j == 0) || (i == 0 && j == last) || (i == last && j == 0) {
				continue
			}
			qrDrawAlignment(grid, positions[i], positions[j])
		}
	}
	qrReserveFormat(grid, size)
	qrDrawVersionBits(grid, size, version)

	isFunction := make([][]bool, size)
	for row := range grid {
		isFunction[row] = make([]bool, size)
		for col := range grid[row] {
			isFunction[row][col] = grid[row][col] != -1
		}
	}
	qrPlaceData(grid, size, qrBuildCodewords(bytes, version))

	bestMask := mask
	bestScore := int(^uint(0) >> 1)
	if bestMask < 0 {
		bestMask = 0
		for mask := 0; mask < 8; mask++ {
			candidate := qrApplyMask(grid, isFunction, size, mask)
			qrDrawFormatBitsBools(candidate, size, mask)
			if score := qrPenalty(candidate, size); score < bestScore {
				bestScore = score
				bestMask = mask
			}
		}
	}
	best := qrApplyMask(grid, isFunction, size, bestMask)
	qrDrawFormatBitsBools(best, size, bestMask)
	return best, nil
}

// qrDrawFormatBitsBools writes the format area on a masked candidate, which
// qrApplyMask returns as booleans rather than the builder's tri-state grid.
func qrDrawFormatBitsBools(grid [][]bool, size, mask int) {
	asInt := make([][]int8, size)
	for row := range grid {
		asInt[row] = make([]int8, size)
		for col, value := range grid[row] {
			if value {
				asInt[row][col] = 1
			} else {
				asInt[row][col] = 0
			}
		}
	}
	qrDrawFormatBits(asInt, size, mask)
	for row := range grid {
		for col := range grid[row] {
			grid[row][col] = asInt[row][col] == 1
		}
	}
}

func absInt(value int) int {
	if value < 0 {
		return -value
	}
	return value
}

func absFloat(value float64) float64 {
	if value < 0 {
		return -value
	}
	return value
}
