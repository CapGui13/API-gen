#!/usr/bin/env python3
"""Offline exact CAS/analytics differential against an isolated Redis server.
Pass REDIS_SERVER or install a local Redis binary. No external service calls.
Run from repository with --baseline-session and --baseline-history for original files.
"""
import argparse, concurrent.futures, json, os, pathlib, re, secrets, shutil, socket, subprocess, tempfile, time
root=pathlib.Path(__file__).resolve().parents[1]
args=argparse.ArgumentParser();args.add_argument('--baseline-session',default=str(root/'session-original.js'));args.add_argument('--baseline-history',default=str(root/'history-original.js'));opts=args.parse_args()
BASE='bf0b2a252d95f0fd6a903e976a1b3d3721bfabd2'
def read_or_base(file,repo_path):
 p=pathlib.Path(file)
 return p.read_text() if p.exists() else subprocess.check_output(['git','show',BASE+':'+repo_path],cwd=root,text=True)
def archive(file):
 raw=read_or_base(file,'lib/play-history.js');snippet=raw[raw.index('const ARCHIVE_LUA = '):raw.index('const IMPORT_LUA = ')]
 return subprocess.check_output(['node','-e',snippet+';process.stdout.write(ARCHIVE_LUA)'],text=True)
def lua(session,history,name):
 raw=read_or_base(session,'api/session.js');m=re.search(r'const '+name+r' = ARCHIVE_LUA \+ `\\n\n([\s\S]*?)\n`;',raw);assert m,name
 return archive(history)+'\n'+m.group(1)
old_host=lua(opts.baseline_session,opts.baseline_history,'SESSION_CAS_LUA');new_host=lua(root/'api/session.js',root/'lib/play-history.js','SESSION_CAS_LUA')
old_guest=lua(opts.baseline_session,opts.baseline_history,'PARTICIPANT_CAS_LUA');new_guest=lua(root/'api/session.js',root/'lib/play-history.js','PARTICIPANT_CAS_LUA')
class RESP:
 def __init__(self,address):
  self.sock=socket.socket(socket.AF_INET,socket.SOCK_STREAM);self.sock.connect(address);self.reader=self.sock.makefile('rb');self.call('AUTH',password)
 def close(self): self.reader.close();self.sock.close()
 def call(self,*args):
  seq=[str(a).encode() if not isinstance(a,bytes) else a for a in args]
  self.sock.sendall(b'*'+str(len(seq)).encode()+b'\r\n'+b''.join(b'$'+str(len(x)).encode()+b'\r\n'+x+b'\r\n' for x in seq))
  return self.read()
 def read(self):
  kind=self.reader.read(1); line=self.reader.readline().rstrip(b'\r\n')
  if kind==b'+':return line.decode()
  if kind==b'-':raise RuntimeError(line.decode())
  if kind==b':':return int(line)
  if kind==b'$':
   n=int(line)
   if n<0:return None
   x=self.reader.read(n);assert self.reader.read(2)==b'\r\n';return x.decode()
  if kind==b'*':return [self.read() for _ in range(int(line))]
  raise RuntimeError(f'bad RESP {kind!r}:{line!r}')
server=os.environ.get('REDIS_SERVER') or shutil.which('redis-server')
if not server: raise SystemExit('Set REDIS_SERVER to a local Redis server binary for this offline test.')
with tempfile.TemporaryDirectory(prefix='redis-actual-',dir=root) as tmp:
 with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as choose:
  choose.bind(('127.0.0.1',0));sock=choose.getsockname()
 password=secrets.token_urlsafe(24)
 proc=subprocess.Popen([server,'--port',str(sock[1]),'--bind','127.0.0.1','--requirepass',password,'--save','','--appendonly','no','--protected-mode','yes','--dir',tmp,'--loglevel','warning'],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
 try:
  for _ in range(100):
   if proc.poll() is not None: raise RuntimeError(proc.stdout.read().decode())
   try:
    probe=RESP(sock);probe.close();break
   except OSError:pass
   time.sleep(.025)
  else:raise RuntimeError('local redis socket unavailable')
  with_sock=RESP(sock); c=with_sock
  print('Redis',re.search(r'redis_version:([^\r\n]+)',c.call('INFO','server')).group(1),'Lua',c.call('EVAL','return _VERSION',0))
  code='fixture';keys=['bridge-session:'+code,'bridge-room-reservation:'+code,'bridge-session-access:'+code,'bridge-room-write-reservation:'+code,'bridge-session-host-write:'+code];gkeys=[keys[0],keys[2],keys[4]]
  pointer='bridge-play-history:pointer:'+code;index='bridge-play-history:index';ttl=5184000
  access='test-access';write='test-host-write';now=1798330000000
  def state(n):
   calls=[{'seat':s,'call':'PASS'} for s in 'NESW'[:n]]
   return json.dumps({'deals':[{'auctionHistory':calls}], 'participants':[{'id':'host','name':'Test'}], 'seatAssignment':{'N':'host'},'deferredRoomMode':False},separators=(',',':'))
  def host(script,version=0,n=1,ac=access,wr=write,at=now):return c.call('EVAL',script,5,*keys,version,at,state(n),ttl,ac,wr,code)
  def guest(script,version=1,n=2,ac=access,at=now+1000):return c.call('EVAL',script,3,*gkeys,version,at,state(n),ttl,ac,code)
  def capture():
   out={};times={}
   for k in sorted(c.call('KEYS','*')):
    typ=c.call('TYPE',k);times[k]=c.call('TTL',k)
    if typ=='string':
     v=c.call('GET',k)
     if k.startswith('bridge-session:') or k.startswith('bridge-play-history:room:'):
      try:v=json.loads(v)
      except json.JSONDecodeError:pass
    elif typ=='zset':v=c.call('ZRANGE',k,0,-1,'WITHSCORES')
    elif typ=='list':v=c.call('LRANGE',k,0,-1)
    else:raise AssertionError(typ)
    out[k]=(typ,v)
   return out,times
  def commands():
   stats=c.call('INFO','commandstats');return sum(int(n) for k,n in re.findall(r'cmdstat_([^:]+):calls=(\d+)',stats) if k not in ('info','config|resetstat','config'))
  def reserved():c.call('SET',keys[1],access,'EX',120);c.call('SET',keys[3],write,'EX',120)
  def durable():c.call('SET',keys[2],access,'EX',120);c.call('SET',keys[4],write,'EX',120)
  def existing():
   reserved();r=host(old_host);assert r[0]==1 and r[-1]==1
  def setup_missing_pointer():existing();c.call('DEL',pointer)
  def setup_archive_failure():existing();c.call('DEL',index);c.call('SET',index,'wrong-type')
  def setup_missing_hostwrite():existing();c.call('DEL',keys[4])
  def setup_bad_snapshot():durable();c.call('SET',keys[0],'{bad')
  def setup_wrong_type():durable();c.call('RPUSH',keys[0],'bad')
  tests=[('first-reserved',reserved,'host',{}),('first-activated',durable,'host',{}),('first-invalid-access',reserved,'host',{'ac':'bad'}),('first-invalid-write',reserved,'host',{'wr':'bad'}),('first-conflict',reserved,'host',{'version':1}),('existing-write',existing,'host',{'version':1,'n':2,'at':now+1000}),('existing-undo',existing,'host',{'version':1,'n':0,'at':now+1000}),('existing-conflict',existing,'host',{'version':0}),('existing-invalid-access',existing,'host',{'version':1,'ac':'bad'}),('existing-invalid-write',existing,'host',{'version':1,'wr':'bad'}),('existing-missing-write',setup_missing_hostwrite,'host',{'version':1}),('archive-repair-host',setup_missing_pointer,'host',{'version':1,'n':2,'at':now+1000}),('archive-failure-host',setup_archive_failure,'host',{'version':1,'n':2,'at':now+1000}),('corrupt-snapshot',setup_bad_snapshot,'host',{'version':1}),('wrong-type',setup_wrong_type,'host',{}),('participant-write',existing,'guest',{}),('participant-missing-write',setup_missing_hostwrite,'guest',{}),('participant-invalid-access',existing,'guest',{'ac':'bad'}),('participant-missing',durable,'guest',{}),('participant-conflict',existing,'guest',{'version':0}),('participant-corrupt',setup_bad_snapshot,'guest',{}),('participant-repair-archive',setup_missing_pointer,'guest',{}),('participant-archive-failure',setup_archive_failure,'guest',{})]
  for name,setup,kind,kw in tests:
   rows=[]
   for db,script in [(0,old_host if kind=='host' else old_guest),(1,new_host if kind=='host' else new_guest)]:
    c.call('SELECT',db);c.call('FLUSHDB');setup();c.call('CONFIG','RESETSTAT')
    try:r=host(script,**kw) if kind=='host' else guest(script,**kw)
    except RuntimeError as err:r=('error','WRONGTYPE' in str(err))
    count=commands();out,times=capture();rows.append((r,out,times,count))
   a,b=rows;assert a[:2]==b[:2],(name,a,b);assert a[2].keys()==b[2].keys() and all(abs(v-b[2][k])<=1 for k,v in a[2].items()),(name,'TTL differs');print(name,a[3],'->',b[3],str(a[0])[:35])
  # Concurrent host CAS writes to same version: exactly one wins, archive stays consistent.
  for i in range(10):
   c.call('SELECT',1);c.call('FLUSHDB');existing()
   def run(n):
    a=RESP(sock)
    try:a.call('SELECT',1);return a.call('EVAL',new_host,5,*keys,1,now+1000,state(n),ttl,access,write,code)
    finally:a.close()
   with concurrent.futures.ThreadPoolExecutor(2) as ex:ra,rb=[x.result() for x in (ex.submit(run,2),ex.submit(run,3))]
   assert sorted([ra[0],rb[0]])==[0,1];assert json.loads(c.call('GET',keys[0]))['version']==2
  c.close();print(f'PASS {len(tests)} actual CAS/analytics exact state+TTL comparisons and 10 concurrent CAS races.')
 finally:
  proc.terminate();proc.wait(timeout=10)
