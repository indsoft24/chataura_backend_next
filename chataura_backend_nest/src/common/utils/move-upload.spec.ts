import { moveUploadToR2 } from './move-upload';

describe('moveUploadToR2', () => {
  const old = { ...process.env };
  afterEach(() => { process.env = { ...old }; });

  it('leaves the url alone when R2 is not set up', async () => {
    delete process.env.ASSET_PUBLIC_BASE;
    expect(await moveUploadToR2('http://x/uploads/a.png')).toBe('http://x/uploads/a.png');
  });
  it('leaves nothing / foreign / odd names alone', async () => {
    process.env.ASSET_PUBLIC_BASE = 'https://cdn.example';
    process.env.R2_ACCOUNT_ID = 'a'; process.env.R2_ACCESS_KEY_ID = 'b'; process.env.R2_SECRET_ACCESS_KEY = 'c'; process.env.R2_BUCKET = 'd';
    expect(await moveUploadToR2(undefined)).toBeUndefined();
    expect(await moveUploadToR2('https://other.com/pic.png')).toBe('https://other.com/pic.png');
    expect(await moveUploadToR2('http://x/uploads/../etc/passwd')).toBe('http://x/uploads/../etc/passwd');
    expect(await moveUploadToR2('http://x/uploads/missing_file.png')).toBe('http://x/uploads/missing_file.png');
  });
});
