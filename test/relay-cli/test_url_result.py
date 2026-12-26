"""Contract tests for an anonymous CDN result. No real network, key or generated jobs."""
import base64
from contextlib import nullcontext
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
from test_gen_image import gen, png, key
import relay_png_download as fetch

HOST = "images.example.org"
URL = "https://" + HOST + "/render.png?sig=example-signature"
GOOD = "93.184.216.34"


def addr(ip):
    return (fetch.socket.AF_INET, fetch.socket.SOCK_STREAM, 6, '', (ip, 443))


class DownloadTransport(unittest.TestCase):
    def test_defensive_target_policy_before_send(self):
        for url in ('http://images.example.org/a', 'https://user@images.example.org/a',
                    'https://images.example.org:444/a', 'https://[::1]/a', 'https://localhost/a',
                    'https://images.example.org/a#fragment', 'https://images.example.org/a\r\n'):
            with self.subTest(url=url), mock.patch.object(fetch,'_public_ips') as resolver:
                with self.assertRaises(fetch.DownloadError):
                    fetch.download_png(url)
                resolver.assert_not_called()

    def test_refuses_unroutable_or_mixed_answers(self):
        for x in ('127.0.0.1','10.1.2.3','169.254.169.254','100.100.100.200','168.63.129.16','224.0.1.1'):
            with self.subTest(ip=x), mock.patch.object(fetch.socket,'getaddrinfo',return_value=[addr(GOOD),addr(x)]), mock.patch.object(fetch,'_PinnedHTTPS') as conn:
                with self.assertRaises(fetch.DownloadError):
                    fetch.download_png(URL)
                conn.assert_not_called()

    def test_pinned_tls_and_hostname(self):
        with mock.patch.object(fetch.ssl,'create_default_context') as context, mock.patch.object(fetch.socket,'socket') as sock:
            c=fetch._PinnedHTTPS(HOST, GOOD, 90)
            c.connect()
            sock.return_value.connect.assert_called_once_with((GOOD,443))
            context.return_value.wrap_socket.assert_called_once_with(sock.return_value,server_hostname=HOST)

    def test_anonymous_get_limits_and_no_redirect(self):
        for status,size,chunks,works in [(200,'3',[b'PNG',b''],True), (200,None,[b'PNG',b''],True),
                                         (307,'0',[],False), (200,'10',[b'xx',b''],False),
                                         (200,'999',[],False),(200,None,[b'x'*33],False)]:
            with self.subTest(status=status,size=size,chunks=chunks):
                resp=mock.Mock(status=status)
                resp.getheader.side_effect=lambda k,d=None: size if k=='Content-Length' else d
                resp.read1.side_effect=chunks
                conn=mock.Mock()
                conn.getresponse.return_value=nullcontext(resp)
                with mock.patch.object(fetch.socket,'getaddrinfo',return_value=[addr(GOOD)]) as resolver, mock.patch.object(fetch,'_PinnedHTTPS',return_value=conn) as socket, mock.patch.object(fetch,'MAX_PNG_BYTES',32):
                    if works:
                        self.assertEqual(fetch.download_png(URL),b'PNG')
                    else:
                        with self.assertRaises(fetch.DownloadError) as e: fetch.download_png(URL)
                        self.assertNotIn('example-signature',str(e.exception))
                    self.assertEqual(resolver.call_count,1)
                    socket.assert_called_once_with(HOST,GOOD,fetch.DOWNLOAD_SECONDS)
                    conn.request.assert_called_once_with('GET','/render.png?sig=example-signature',
                            headers={'Accept':'image/png','Accept-Encoding':'identity'})
                    conn.close.assert_called_once()


class Output(unittest.TestCase):
    def call(self, destination, entry):
        return gen.generate_and_save(prompt='red vase', api_key=key, output_dir=Path(destination),size='1024x1024',
             opener=lambda *a,**kw: {'data':[entry],'usage':{'image_tokens':1650, 'receipt':URL}})

    def test_url_fallback_no_key_or_url_in_output_pair(self):
        image=png(1254,1254)
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(gen,'download_png',return_value=image) as download:
            row=self.call(folder,{'url':URL,'revised_prompt':'vase '+URL})[0]
            download.assert_called_once_with(URL)
            self.assertEqual(Path(row['png_path']).read_bytes(),image)
            meta=Path(row['json_path']).read_text()
            for secret in (key,'example-signature',HOST):
                self.assertNotIn(secret,meta)
                self.assertNotIn(secret,json.dumps(row))
            self.assertEqual(json.loads(meta)['actual_size'],{'width':1254,'height':1254})

    def test_b64_precedence_and_malformed_response_never_falls_back(self):
        image=png(1254,1254)
        for value,ok in ((base64.b64encode(image).decode(),True),('bad%',False)):
            with tempfile.TemporaryDirectory() as folder, mock.patch.object(gen,'download_png') as dl:
                if ok: self.call(folder,{'url':URL,'b64_json':value})
                else:
                    with self.assertRaises(gen.ImageGenError): self.call(folder,{'url':URL,'b64_json':value})
                    self.assertFalse(list(Path(folder).iterdir()))
                dl.assert_not_called()

    def test_encoded_credential_never_sent(self):
        escaped = '%2573' + key[1:]
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(gen, 'download_png') as download:
            with self.assertRaises(gen.ImageGenError):
                self.call(folder, {'url': URL + escaped})
            download.assert_not_called()

    def test_valid_checksum_cannot_hide_invalid_compressed_pixels(self):
        import struct, zlib
        media = png(1254, 1254)
        marker = media.index(b'IDAT')
        n, = struct.unpack_from('>I',media,marker-4)
        fake = b'IDAT' + b'not a PNG pixel stream'
        invalid = (media[:marker-4] + struct.pack('>I',len(fake)-4) + fake +
                   struct.pack('>I',zlib.crc32(fake)) + media[marker+8+n:])
        self.assertFalse(gen._has_complete_png(invalid))

    def test_downloaded_wrong_payload_no_artifacts(self):
        for media in (b'<html>bad', png(511,512), png(1254,1254)[:-3]):
            with tempfile.TemporaryDirectory() as folder, mock.patch.object(gen,'download_png',return_value=media):
                with self.assertRaises(gen.ImageGenError): self.call(folder,{'url':URL})
                self.assertFalse(list(Path(folder).iterdir()))

    def test_downloaded_variable_dimensions_keep_raw_png_without_replay(self):
        image=png(1536,1024)
        post=mock.Mock(return_value={'data':[{'url':URL}]})
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(gen,'download_png',return_value=image) as dl:
            row=gen.generate_and_save(prompt='red vase',api_key=key,output_dir=Path(folder),
                                      size='1536x1024',opener=post)[0]
            post.assert_called_once()
            dl.assert_called_once_with(URL)
            self.assertEqual(Path(row['png_path']).read_bytes(),image)
            meta=json.loads(Path(row['json_path']).read_text())
            self.assertEqual(meta['requested_size'],'1536x1024')
            self.assertEqual(meta['actual_size'],{'width':1536,'height':1024})

class ExplicitProxy(unittest.TestCase):
    proxy = ('proxy.example.org', 80)

    def test_tunnel_receives_only_numeric_ip_and_tls_receives_original_name(self):
        with mock.patch.object(fetch.ssl, 'create_default_context') as ctx, mock.patch.object(fetch.http.client, 'HTTPConnection') as cls:
            c=fetch._TunnelHTTPS(HOST, GOOD, self.proxy, 8)
            c.connect()
            cls.return_value.set_tunnel.assert_called_once_with(GOOD, 443)
            ctx.return_value.wrap_socket.assert_called_once_with(cls.return_value.sock,server_hostname=HOST)
            cls.return_value.close.assert_called_once()

    def test_explicit_resolver_and_get_do_not_share_secrets(self):
        dns=mock.Mock(status=200)
        dns.getheader.side_effect=lambda k,d=None:d
        dns.read.return_value=json.dumps({"Status":0, "Question":[{"type":1, "name": HOST+"."}],
                                         "Answer":[{"type":1,"data": GOOD}]}).encode()
        f=mock.Mock(); f.getresponse.return_value=nullcontext(dns)
        result=mock.Mock(status=200)
        result.getheader.side_effect=lambda k,d=None:d
        result.read1.side_effect=[b'png',b'']
        object_conn=mock.Mock();object_conn.getresponse.return_value=nullcontext(result)
        with mock.patch.dict(gen.os.environ,{'FREE_CREATION_IMAGE_PINNED_PROXY':'1'}), mock.patch.object(fetch,'getproxies',return_value={'https':'http://proxy.example.org:80'}), mock.patch.object(fetch,'_TunnelHTTPS',side_effect=[f,object_conn]) as connect, mock.patch.object(fetch,'_public_ips') as system_resolver:
            self.assertEqual(fetch.download_png(URL),b'png')
            system_resolver.assert_not_called()
            self.assertEqual(connect.call_args_list, [mock.call('dns.google','dns.google',self.proxy,fetch.RESOLVER_SECONDS),
                                                      mock.call(HOST,GOOD,self.proxy,fetch.DOWNLOAD_SECONDS)])
            self.assertEqual(f.request.call_args.args,('GET','/resolve?name=images.example.org&type=A'))
            self.assertNotIn('sig=',str(f.request.call_args))
            self.assertNotIn('authorization',str(object_conn.request.call_args).lower())

    def test_rejects_unsafe_resolver_answers_or_authenticated_proxy(self):
        with mock.patch.object(fetch,'getproxies',return_value={'https':'http://user:secret@proxy.example.org:80'}):
            with self.assertRaises(fetch.DownloadError):fetch._proxy_settings()
        for records in [[GOOD,'127.0.0.1'],['169.254.169.254'],[]]:
            response=mock.Mock(status=200)
            response.getheader.side_effect=lambda k,d=None:d
            response.read.return_value=json.dumps({"Status":0,"Question":[{"name":HOST,"type":1}],
                                          "Answer":[{"type":1,"data":r} for r in records]}).encode()
            c=mock.Mock();c.getresponse.return_value=nullcontext(response)
            with mock.patch.object(fetch,'_TunnelHTTPS',return_value=c) as connect:
                with self.assertRaises(fetch.DownloadError):fetch._proxy_public_ips(HOST,self.proxy)
                self.assertEqual(connect.call_count,1) # only the fixed resolver, no CDN
