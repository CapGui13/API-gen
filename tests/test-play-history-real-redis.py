#!/usr/bin/env python3
"""Offline production-module regression: isolated real Redis behind a REST fixture.
REDIS_SERVER=/path/to/redis-server python tests/test-play-history-real-redis.py
No calls to the hosting provider or the production database.
"""
import json, os, pathlib, shutil, socket, subprocess, tempfile, time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
root=pathlib.Path(__file__).resolve().parents[1]
server=os.environ.get('REDIS_SERVER') or shutil.which('redis-server')
assert server,'Set REDIS_SERVER to a local binary'
class RESP:
 def __init__(self,address):
  self.sock=socket.create_connection(address);self.f=self.sock.makefile('rb')
 def __enter__(self):return self
 def __exit__(self,*args):self.f.close();self.sock.close()
 def call(self,*args):
  data=[str(a).encode() for a in args]
  self.sock.sendall(b'*'+str(len(data)).encode()+b'\r\n'+b''.join(b'$'+str(len(a)).encode()+b'\r\n'+a+b'\r\n' for a in data))
  return self.read()
 def read(self):
  kind=self.f.read(1); line=self.f.readline().rstrip(b'\r\n')
  if kind==b'+':return line.decode()
  if kind==b'-':raise RuntimeError(line.decode())
  if kind==b':':return int(line)
  if kind==b'$':
   n=int(line)
   if n<0:return None
   v=self.f.read(n);assert self.f.read(2)==b'\r\n';return v.decode()
  if kind==b'*':return [self.read() for _ in range(int(line))]
  raise RuntimeError((kind,line))

index='bridge-play-history:index';state='bridge-play-history:bootstrap-v1';prefix='bridge-play-history:room:'
def old_page(c,off,cutoff):
 c.call('ZREMRANGEBYSCORE',index,'-inf',cutoff)
 ids=c.call('ZREVRANGE',index,off,off+99)
 rows=c.call('MGET',*[prefix+x for x in ids]) if ids else []
 return [len(ids),rows,c.call('GET',state)]
with tempfile.TemporaryDirectory() as tmp:
 with socket.socket() as s:s.bind(('127.0.0.1',0)); addr=s.getsockname()
 p=subprocess.Popen([server,'--port',str(addr[1]),'--bind','127.0.0.1','--save','','--appendonly','no','--dir',tmp,'--loglevel','warning'],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
 try:
  for _ in range(100):
   if p.poll() is not None:raise RuntimeError(p.stdout.read().decode())
   try:
    with RESP(addr) as c:assert c.call('PING')=='PONG';break
   except OSError:time.sleep(.03)
  else:raise RuntimeError('Redis not started')
  commands=[]; fail=False
  class REST(BaseHTTPRequestHandler):
   def log_message(self,*args):pass
   def do_POST(self):
    assert self.headers['Authorization']=='Bearer fixture-token'
    command=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
    commands.append(command[0])
    try:
     if fail:raise RuntimeError('fixture upstream failure')
     with RESP(addr) as c: result=c.call(*command)
     status=200;body={'result':result}
    except RuntimeError as err:status=503;body={'error':str(err)}
    raw=json.dumps(body).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(raw)
  http=ThreadingHTTPServer(('127.0.0.1',0),REST);threading.Thread(target=http.serve_forever,daemon=True).start()
  env={**os.environ,'UPSTASH_REDIS_REST_URL':f'http://127.0.0.1:{http.server_port}','UPSTASH_REDIS_REST_TOKEN':'fixture-token'}
  def run(js):
   proc=subprocess.run(['node','-e',js],cwd=root,env=env,capture_output=True,text=True,check=True)
   return json.loads(proc.stdout)
  js="const h=require('./lib/play-history'); h.listHistory(OFFSET).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e);process.exit(1)});"
  # Reuse production projection, independently verify ordering and all exposed fields against old multi-command reads.
  projection="const h=require('./lib/play-history'); const data=JSON.parse(process.argv[1]); console.log(JSON.stringify({rooms:data[1].filter(Boolean).map(h.publicRecord),nextOffset:data[0]===100?data[3]+100:null,bootstrapDone:data[2]==='done'}))"
  now=int(time.time()*1000);cutoff=now-365*86400000
  checked=0
  with RESP(addr) as c:
   for count in (0,1,99,100,101,201):
    for done in (False,True):
     c.call('FLUSHDB')
     if done:c.call('SET',state,'done')
     for i in range(count):
      id=f'id:{i:03d}';c.call('ZADD',index,now+i,id)
      # Include absent expired records and ties in ordering.
      if i%23!=5:
       r={'id':id,'code':str(1000+i),'historical':bool(i%2),'firstSavedAt':now,'observedAt':now,'lastSavedAt':now,'loaded':4,'started':3,'completed':2,'calls':5,'everStarted':3,'everCompleted':2,'mode':'deferred' if i%2 else 'live','names':{'Test':True},'humanNames':{'Test':True},'durationMs':123000,'durationSegments':1,'days':{}}
       c.call('SET',prefix+id,json.dumps(r))
     c.call('ZADD',index,cutoff-1000,'expired')
     for off in range(0,(count//100+2)*100,100):
      old=old_page(c,off,cutoff)
      expected=json.loads(subprocess.check_output(['node','-e',projection,json.dumps(old+[off])],cwd=root,text=True))
      before=len(commands);actual=run(js.replace('OFFSET',str(off)))
      assert actual==expected,(count,done,off)
      assert commands[before:]==['EVAL'];checked+=1
   c.call('SET',state,'done')
   before=len(commands);assert run("require('./lib/play-history').bootstrap().then(r=>console.log(JSON.stringify(r)))")=={'done':True}
   assert commands[before:]==['GET'];assert c.call('GET','bridge-play-history:bootstrap-lock-v1') is None
   c.call('DEL',state)
   for _ in range(80):
    if run("require('./lib/play-history').bootstrap().then(r=>console.log(JSON.stringify(r)))")=={'done':True}:break
   else:raise AssertionError('Migration not complete')
   assert c.call('GET',state)=='done' and c.call('GET','bridge-play-history:bootstrap-lock-v1') is None
  # Endpoint actually invokes production module and masks deferred IDs.
  invoke="""const h=require('./api/play-history'); (async()=>{let code=0,headers={},body;
  await h({headers:{origin:'https://capgui13.github.io'},method:'GET',query:{}},{setHeader(k,v){headers[k]=v},status(v){code=v;return this},json(v){body=v;return this}});
  console.log(JSON.stringify({code,headers,body}));})()"""
  actual=run(invoke);assert actual['code']==200
  assert len(actual['body']['rooms'])>0
  for r in actual['body']['rooms']:
   assert len(r['id'])==64 and 'id:' not in r['id']
   if r['mode']=='deferred':assert r['code'].startswith('D-')
  assert actual['headers']['Cache-Control']=='no-store, private, max-age=0'
  fail=True;actual=run(invoke)
  assert actual['code']==503 and actual['body']=={'error':'history-unavailable'} and actual['headers']['Retry-After']=='2'
  print(f'PASS {checked} real Redis page comparisons, one REST request each, completed migration one GET, anonymized HTTP output and 503.')
  http.shutdown()
 finally:p.terminate();p.wait(timeout=10)
