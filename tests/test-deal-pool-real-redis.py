#!/usr/bin/env python3
"""Differential test using a dedicated local Redis server on a loopback-only TCP socket.
Set REDIS_SERVER to a local executable if not on PATH. No network or persistence.
"""
import concurrent.futures, json, os, pathlib, random, re, secrets, shutil, socket, subprocess, tempfile, time
root=pathlib.Path(__file__).resolve().parents[1]
new=re.search(r'const TAKE_LUA = `\n([\s\S]*?)\n`;', (root/'api/deal-pool.js').read_text()).group(1)
# Reference exact original V3 loop (same constraint matcher prologue).
old=new[:new.index('-- Redis charges each redis.call inside EVAL.')]+'''for i = 1, scanLimit do
  if #acceptedIds >= wanted then break end
  local id = redis.call('LPOP', readyKey)
  if not id then break end
  local raw = redis.call('HGET', dataKey, id)
  if raw then
    local ok, rec = pcall(cjson.decode, raw)
    if ok and matches(rec) then
      table.insert(acceptedIds, id)
      table.insert(acceptedRaw, raw)
    else
      redis.call('RPUSH', readyKey, id)
    end
  end
end
if #acceptedIds < wanted then
  for _, id in ipairs(acceptedIds) do redis.call('RPUSH', readyKey, id) end
  return {}
end
for _, id in ipairs(acceptedIds) do redis.call('HDEL', dataKey, id) end
return acceptedRaw'''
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
def record(value):
 return json.dumps({'meta':{'hcp':{'N':value,'E':value+1,'S':value+2,'W':value+3},'lengths':{'N':{'S':value%5}},'lineHcp':{'NS':value*2+2,'EW':value*2+4}}},separators=(',',':'))
def fixture(values):
 ids=[f'id{i}' for i in range(len(values))]; data={k:record(v) if isinstance(v,int) else '{broken' for k,v in zip(ids,values) if v!='missing'};return ids,data
def seed(c,prefix,ids,data):
 c.call('DEL',prefix+':ready',prefix+':data')
 if ids:c.call('RPUSH',prefix+':ready',*ids)
 if data:c.call('HSET',prefix+':data',*(x for pair in data.items() for x in pair))
def state(c,prefix):
 q=c.call('LRANGE',prefix+':ready',0,-1); rows=c.call('HGETALL',prefix+':data');return q,dict(zip(rows[::2],rows[1::2]))
def invoke(c,script,prefix,n,cap,seats,cons):return c.call('EVAL',script,2,prefix+':data',prefix+':ready',n,cap,json.dumps(seats),json.dumps(cons))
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
  cases=0
  def check(ids,data,n,cap,seats,cons,label):
   global cases
   seed(c,'old',ids,data);seed(c,'new',ids,data)
   a=invoke(c,old,'old',n,cap,seats,cons);b=invoke(c,new,'new',n,cap,seats,cons)
   assert a==b,(label,'returned data differs');assert state(c,'old')==state(c,'new'),(label,'queue/data differs');cases+=1
   return a,state(c,'new')
  cons={'seats':{'N':{'hcpMin':12}}}
  # Explicit stale and duplicate handling, rotation, no rescan, and all-or-none.
  ids,d=fixture([0,'missing',12,0,12,12]);ids.insert(5,ids[2]);result,(queue,data)=check(ids,d,2,4,{},cons,'rotation-failure-no-rescan');assert result==[];assert queue==[ids[4],ids[5],ids[6],ids[0],ids[3],ids[2]]
  ids,d=fixture([0,'bad',12,0,12]); result,(queue,data)=check(ids,d,1,5,{},cons,'single-match-rotation');assert len(result)==1;assert queue==[ids[3],ids[4],ids[0],ids[1]]
  ids,d=fixture([12,12,0]);ids.insert(1,ids[0]);check(ids,d,2,4,{},cons,'duplicate-existing-semantics')
  for n in (1,2,8,20,40):check(*fixture([12]*2000),n,max(120,n*80),{}, {},f'ordinary-{n}')
  for n,cap in ((40,3200),(40,2000),(1,120)):check(*fixture([0]*cap),n,cap,{},cons,f'impossible-{cap}')
  rng=random.Random(20261227)
  for i in range(300):
   vals=[rng.choice([0,5,9,12,13,16,20,'missing','bad']) for _ in range(rng.randrange(201))];ids,d=fixture(vals)
   if len(ids)>1 and i%7==0:ids.insert(rng.randrange(len(ids)),ids[0]);
   check(ids,d,rng.randrange(1,41),rng.randrange(1,241),{s:rng.choice([True,False]) for s in 'NESW'},{'seats':{'N':{'hcpMin':rng.randrange(0,20),'suit':'S','suitMinLength':rng.randrange(5)}},'lines':{'NS':{'hcpMin':rng.randrange(0,40)}}},f'random-{i}')
  # Two genuine concurrent clients: exactly one all-or-nothing success if 40 stock and 20+30 demand.
  for i in range(12):
   ids,d=fixture([12]*40);seed(c,'race',ids,d)
   def run(n):
    p=RESP(sock)
    try:return invoke(p,new,'race',n,80,{}, {})
    finally:p.close()
   with concurrent.futures.ThreadPoolExecutor(2) as ex: a,b=[f.result() for f in (ex.submit(run,20),ex.submit(run,30))]
   assert sorted([len(a),len(b)]) in ([0,20],[0,30]);assert len(state(c,'race')[0])==40-len(a)-len(b);assert len(state(c,'race')[1])==40-len(a)-len(b)
  c.close();print(f'PASS {cases} actual Redis EVAL differential cases, 12 concurrent all-or-nothing races; loopback TCP only.')
 finally:
  proc.terminate();proc.wait(timeout=10)
