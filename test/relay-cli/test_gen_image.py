"""No network or real credentials: exercise the reused CLI as a user invokes it."""
import base64, contextlib, errno, http.client, io, json, os, struct, sys, tempfile, time, unittest, urllib.error, zlib
from pathlib import Path
from unittest import mock
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
import gen_image as gen
key = 'sk-test-key-never-published-12345'
def png(width, height):
    def chunk(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d))
    return gen._PNG_SIGNATURE + chunk(b'IHDR',struct.pack('>IIBBBBB',width,height,8,0,0,0,0)) + chunk(b'IDAT',zlib.compress(bytes((width+1)*height))) + chunk(b'IEND',b'')
class TestRelay(unittest.TestCase):
    def test_cli(self):
        for size,wh in [('1024x1024',(1254,1254)),('1536x1024',(1448,1086))]:
            with self.subTest(size=size), tempfile.TemporaryDirectory() as path:
                image=png(*wh); called=[]
                def post(url, payload, **opts):
                    called.append(url)
                    assert opts['timeout']>=300 and opts['api_key']==key
                    assert payload=={'model':'gpt-image-2.6','prompt':'red vase','n':1,'size':size}
                    if len(called)<=2: raise http.client.RemoteDisconnected('private '+key)
                    return {'data':[{'b64_json':base64.b64encode(image).decode(),'revised_prompt':key}], 'usage':{'tokens':1650,'bad':key}}
                stdout,stderr=io.StringIO(),io.StringIO()
                with mock.patch.dict(os.environ,{'OPENAI_API_KEY':key}), mock.patch.object(gen,'_post_json',post), mock.patch('time.sleep'), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    self.assertEqual(gen.main(['red vase','--slug','red-vase','--size',size,'--output-dir',path]),0)
                self.assertEqual(called,[gen.DEFAULT_BASE_URL+'/images/generations']*3)
                self.assertNotIn(key,stdout.getvalue()+stderr.getvalue())
                p=next(Path(path).glob('*.png')); meta=p.with_suffix('.json').read_text()
                self.assertEqual(p.read_bytes(),image); self.assertNotIn(key,meta)
                data=json.loads(meta); self.assertEqual(data['prompt'],'red vase');self.assertEqual(data['actual_size'],dict(zip(('width','height'),wh)))
                self.assertEqual(data['attempts'],3);self.assertEqual(data['usage']['tokens'],1650)
    def test_variable_safe_dimensions_keep_raw_png_and_requested_size(self):
        for model in gen.ALLOWED_MODELS:
            for size,wh in [('1024x1024',(1024,1024)),('1024x1024',(1080,1440)),
                            ('1536x1024',(1536,1024)),('1536x1024',(1536,864)),
                            ('1536x1024',(1254,1254))]:
                with self.subTest(model=model,size=size,wh=wh), tempfile.TemporaryDirectory() as path:
                    image=png(*wh)
                    post=mock.Mock(return_value={'data':[{'b64_json':base64.b64encode(image).decode()}]})
                    row=gen.generate_and_save(prompt='red vase', api_key=key, output_dir=Path(path),
                                              model=model, size=size, opener=post)[0]
                    post.assert_called_once_with(gen.DEFAULT_BASE_URL+'/images/generations',
                                                {'model':model,'prompt':'red vase','n':1,'size':size},
                                                api_key=key,timeout=gen.DEFAULT_TIMEOUT_SEC)
                    self.assertEqual(Path(row['png_path']).read_bytes(),image)
                    meta=json.loads(Path(row['json_path']).read_text())
                    self.assertEqual(meta['requested_size'],size)
                    self.assertEqual(meta['actual_size'],dict(zip(('width','height'),wh)))
                    self.assertEqual((row['width'],row['height'],row['attempts']),(*wh,1))
    def test_geometry_bounds_and_malformed_headers_do_not_replay(self):
        good=png(512,512)
        self.assertTrue(gen._has_complete_png(good))
        self.assertTrue(gen._safe_result_dimensions((8192,512)))
        self.assertTrue(gen._safe_result_dimensions((6400,5000)))
        def header(width,height):
            data=b'IHDR'+struct.pack('>IIBBBBB',width,height,8,0,0,0,0)
            return gen._PNG_SIGNATURE+struct.pack('>I',13)+data+struct.pack('>I',zlib.crc32(data))
        for media,error in [
            (header(511,512),'Unsafe PNG dimensions: 511x512'),
            (header(0,512),'Unsafe PNG dimensions: 0x512'),
            (header(8193,512),'Unsafe PNG dimensions: 8193x512'),
            (header(6401,5000),'Unsafe PNG dimensions: 6401x5000'),
            (good[:24],'not a valid PNG header'),
            (good[:8]+struct.pack('>I',12)+good[12:],'not a valid PNG header'),
            (b'<html>bad','not a valid PNG header'),
            (good[:-3],'artifact integrity check'),
        ]:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as path:
                post=mock.Mock(return_value={'data':[{'b64_json':base64.b64encode(media).decode()}]})
                with self.assertRaisesRegex(gen.ImageGenError,error):
                    gen.generate_and_save(prompt='x',api_key=key,output_dir=Path(path),opener=post)
                self.assertEqual(post.call_count,1)
                self.assertFalse(list(Path(path).iterdir()))
    def test_inline_byte_limit_without_network_replay_or_artifacts(self):
        media=png(1024,1024)
        post=mock.Mock(return_value={'data':[{'b64_json':base64.b64encode(media).decode()}]})
        with tempfile.TemporaryDirectory() as path, mock.patch.object(gen,'MAX_RESULT_PNG_BYTES',len(media)-1):
            with self.assertRaisesRegex(gen.ImageGenError,'size limit'):
                gen.generate_and_save(prompt='x',api_key=key,output_dir=Path(path),opener=post)
            self.assertEqual(post.call_count,1)
            self.assertFalse(list(Path(path).iterdir()))
    def test_reject_before_network(self):
        for opts in [{'size':'2048x2048'}, {'base_url':'https://unauthorized.invalid/v1'}, {'model':'gpt-4'}, {'retries':3}, {'timeout':20},{'n':0}]:
            with self.subTest(opts=opts):
                spy=mock.Mock()
                with self.assertRaises(ValueError): gen.request_image_generation(prompt='red vase',api_key=key,opener=spy,**opts)
                spy.assert_not_called()
    def test_no_http_or_timeout_replay(self):
        for exc in [urllib.error.HTTPError('','429',key,None,None),TimeoutError('no reply'),OSError(errno.ENOENT,'not network')]:
            with self.subTest(exc=type(exc).__name__):
                spy=mock.Mock(side_effect=exc)
                with self.assertRaises(gen.ImageGenError): gen.request_image_generation(prompt='x',api_key=key,opener=spy)
                self.assertEqual(spy.call_count,1)
    def test_wrong_response_no_files(self):
        for entry in [{'url':'https://not-followed.invalid/'+key},{'b64_json':'bad%%'},{'b64_json':base64.b64encode(png(1,1)).decode()}]:
            with self.subTest(kind=list(entry)), tempfile.TemporaryDirectory() as path:
                with self.assertRaises(gen.ImageGenError) as ctx:
                    gen.generate_and_save(prompt='x', api_key=key, output_dir=Path(path), opener=lambda *a,**kw: {'data':[entry]})
                self.assertNotIn(key,str(ctx.exception));self.assertFalse(list(Path(path).iterdir()))
                if 'url' in entry:
                    self.assertIn('credential',str(ctx.exception))
                    self.assertNotIn('not-followed',str(ctx.exception))
    def test_corrupt_idat_and_header_only_rejected(self):
        sample=png(1254,1254)
        changed=bytearray(sample); changed[45] ^= 255
        self.assertFalse(gen._has_complete_png(bytes(changed)))
        self.assertFalse(gen._has_complete_png(sample[:33]+sample[-12:]))
    def test_only_five_and_2_workers(self):
        self.assertEqual(len(gen.ALLOWED_MODELS),5);self.assertEqual(gen.validate_concurrency(2),2)
        with self.assertRaises(ValueError):gen.validate_concurrency(3)
        with self.assertRaises(ValueError):gen.generate_batch([{'prompt':'x','base_url':'https://wrong.invalid'}], api_key=key)
if __name__=='__main__':unittest.main()
