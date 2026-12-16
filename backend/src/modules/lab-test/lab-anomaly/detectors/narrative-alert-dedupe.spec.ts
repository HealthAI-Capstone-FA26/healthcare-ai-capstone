import { TtlKeySet } from './narrative-alert-dedupe';

describe('TtlKeySet', () => {
    it('lần đầu true, lần sau false trong TTL', () => {
        const s = new TtlKeySet(1000);
        expect(s.markIfNew('a', 0)).toBe(true);
        expect(s.markIfNew('a', 500)).toBe(false);
    });
    it('hết TTL thì true lại', () => {
        const s = new TtlKeySet(1000);
        s.markIfNew('a', 0);
        expect(s.markIfNew('a', 1000)).toBe(true);
    });
    it('forget cho phép thử lại', () => {
        const s = new TtlKeySet(1000);
        s.markIfNew('a', 0);
        s.forget('a');
        expect(s.markIfNew('a', 1)).toBe(true);
    });
    it('giới hạn kích thước: đẩy mục cũ nhất ra', () => {
        const s = new TtlKeySet(10_000, 3);
        ['a', 'b', 'c'].forEach((k, i) => s.markIfNew(k, i));
        s.markIfNew('d', 4); // đẩy 'a'
        expect(s.markIfNew('a', 5)).toBe(true);
        expect(s.markIfNew('d', 6)).toBe(false);
    });
});
