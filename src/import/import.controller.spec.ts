import { ImportController } from './import.controller';

describe('ImportController.parseImportFile', () => {
    const clerkUser = { clerkId: 'clerk_1' } as any;
    const controller = new ImportController(
        { findByClerkId: jest.fn().mockResolvedValue({ id: 'user-1' }) } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
    );

    it('parses Pocket CSV export with pipe-delimited tags', async () => {
        const csv = [
            'title,url,time_added,tags,status',
            '"Great Essay",https://example.com/essay,1700000000,ai|engineering,unread',
            '"Duplicate",https://example.com/essay/,1700000001,ai,unread',
        ].join('\n');

        const res = await controller.parseImportFile({ content: csv, format: 'csv' }, clerkUser);
        expect(res.source).toBe('Pocket');
        expect(res.total).toBe(1);
        expect(res.bookmarks[0]).toMatchObject({
            url: 'https://example.com/essay',
            title: 'Great Essay',
            tags: ['ai', 'engineering'],
        });
    });

    it('parses Omnivore JSON export with label objects', async () => {
        const json = JSON.stringify([
            {
                title: 'Distributed Systems Notes',
                originalUrl: 'https://example.org/dist',
                savedAt: '2025-11-01T12:00:00Z',
                labels: [{ name: 'systems' }, { name: 'databases' }],
            },
        ]);

        const res = await controller.parseImportFile({ content: json, format: 'json' }, clerkUser);
        expect(res.source).toBe('Omnivore');
        expect(res.total).toBe(1);
        expect(res.bookmarks[0].tags).toEqual(['systems', 'databases']);
    });

    it('parses Readwise Reader CSV export', async () => {
        const csv = [
            'URL,Title,Author,Category,Document tags,Saved date',
            'https://blog.example.com/post,"Reader Post",Jane,article,"reading,tech",2026-01-10',
        ].join('\n');

        const res = await controller.parseImportFile({ content: csv, format: 'csv' }, clerkUser);
        expect(res.source).toBe('Readwise Reader');
        expect(res.total).toBe(1);
        expect(res.bookmarks[0].tags).toEqual(['reading', 'tech']);
    });

    it('parses Netscape Browser Bookmarks HTML', async () => {
        const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
<DT><A HREF="https://news.ycombinator.com/item?id=1" ADD_DATE="1700000000" TAGS="hn,dev">HN Thread</A>
<DT><A HREF="javascript:void(0)">Bookmarklet</A>
</DL>`;

        const res = await controller.parseImportFile({ content: html, format: 'html' }, clerkUser);
        expect(res.source).toBe('Browser Bookmarks');
        expect(res.total).toBe(1);
        expect(res.bookmarks[0].title).toBe('HN Thread');
    });
});
