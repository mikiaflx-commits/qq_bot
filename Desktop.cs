using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class Settings {
    public string appId { get; set; }
    public string appSecret { get; set; }
    public string[] groups { get; set; }
    public string key { get; set; }
}

internal sealed class DigestWindow : Form {
    static readonly Color Ink = Color.FromArgb(24, 45, 65);
    static readonly Color Dim = Color.FromArgb(80, 103, 124);
    static readonly Color Accent = Color.FromArgb(0, 102, 99);
    static readonly Color Pale = Color.FromArgb(226, 244, 240);
    static readonly Color Warn = Color.FromArgb(163, 60, 17);
    static readonly string Home = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQPrivateDigest");
    static readonly string FileName = Path.Combine(Folder, "settings.bin");
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    TextBox app, secret, groupNames;
    Label state, pairing, daily, tip, badge;
    Button start, copy;
    Process worker;
    string key, command;
    bool closing;
    static Font Face(float size, bool bold) {
        return new Font("Microsoft YaHei UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
    }
    static Label Caption(Control panel,string text,int x,int y,int w,int h,float size,Color color,bool bold = false) {
        var label = new Label {Text=text, Bounds=new Rectangle(x,y,w,h), ForeColor=color, AutoSize=false,
            Font=Face(size,bold), TextAlign=ContentAlignment.MiddleLeft, UseMnemonic=false, BackColor=Color.Transparent};
        panel.Controls.Add(label);
        return label;
    }
    static Button ActionButton(Control panel,string text,int x,int y,int w,int h, bool primary, EventHandler click) {
        var b = new Button {Text=text, Bounds=new Rectangle(x,y,w,h), BackColor=primary ? Accent : Pale,
            ForeColor=primary ? Color.White : Accent, FlatStyle=FlatStyle.Flat, Font=Face(10,true),
            Cursor=Cursors.Hand, UseVisualStyleBackColor=false};
        b.FlatAppearance.BorderSize = 0;
        b.Click += click;
        panel.Controls.Add(b);
        return b;
    }
    static TextBox Input(Control panel, string name, int y, bool lines = false) {
        var box = new TextBox {Bounds=new Rectangle(23,y,326, lines ? 111 : 30), Font=Face(11,false), AccessibleName=name,
            BorderStyle=BorderStyle.FixedSingle, ForeColor=Ink, Multiline=lines,
            ScrollBars=lines ? ScrollBars.Vertical : ScrollBars.None, WordWrap=false, AcceptsReturn=lines};
        panel.Controls.Add(box);
        return box;
    }

    public DigestWindow(bool preview) {
        SuspendLayout();
        Text = "群消息助手  ·  QQ 私聊版";
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96,96);
        ClientSize = new Size(830,609);
        BackColor = Color.FromArgb(241,245,248);
        Font = Face(10,false);
        ForeColor = Ink;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScroll = true;
        Caption(this,"群消息助手",26,17,310,40,19,Ink,true);
        Caption(this,"把选中的文字私发给机器人，按群整理成一份晚报。",28,59,620,24,10,Dim);
        badge = Caption(this,"未连接",677,29,123,35,10,Accent,true);
        badge.BackColor = Pale;
        badge.TextAlign = ContentAlignment.MiddleCenter;
        var left = new Panel {Bounds=new Rectangle(28,102,372,420),BackColor=Color.White};
        var right = new Panel {Bounds=new Rectangle(418,102,384,420),BackColor=Color.White};
        Controls.Add(left);
        Controls.Add(right);

        Caption(left,"本机设置",21,12,175,37,13,Ink,true);
        var link = ActionButton(left,"QQ 开放平台 ↗",213,14,136,35,false,delegate {
            try { Process.Start(new ProcessStartInfo("https://q.qq.com/") {UseShellExecute=true}); }
            catch { ShowTip("请在浏览器中打开 q.qq.com 创建机器人。",true); }
        });
        link.Font=Face(9.5f,true);
        Caption(left,"机器人 AppID",21,58,320,23,10,Ink,true);
        app = Input(left,"机器人 AppID",85);
        Caption(left,"机器人 AppSecret",21,126,320,23,10,Ink,true);
        secret = Input(left,"机器人 AppSecret",153);
        secret.UseSystemPasswordChar = true;
        Caption(left,"群名或简称",21,195,126,25,10,Ink,true);
        Caption(left,"每行一个，最多 12 个",170,195,182,25,9,Dim);
        groupNames = Input(left,"群名或简称，每行一个",226,true);
        Caption(left,"仅用作分类标签，无需群号。移除标签并连接后，对应记录将从本机清除。",21,346,333,58,9,Dim);

        Caption(right,"私聊绑定",21,12,340,37,13,Ink,true);
        state = Caption(right,"连接后，在 QQ 私聊机器人发送下方指令。",21,54,340,42,9.5f,Dim);
        pairing = Caption(right,"等待连接",23,103,230,41,11,Accent,true);
        pairing.BackColor = Pale;
        pairing.TextAlign = ContentAlignment.MiddleCenter;
        copy = ActionButton(right,"复制指令",259,103,101,41,false,delegate {
            try { if (!String.IsNullOrEmpty(command)) { Clipboard.SetText(command); ShowTip("已复制绑定指令。请只发给自己的机器人。",false); } }
            catch { ShowTip("剪贴板不可用，请手动输入绑定指令。",true); }
        });
        copy.Enabled = false;
        Caption(right,"每天 21:00  ·  北京时间",21,160,340,34,12,Ink,true);
        daily = Caption(right,"推送需要电脑在线并保持程序运行。",21,196,340,45,9.5f,Dim);
        var rule = new Panel {Bounds=new Rectangle(23,253,337,1), BackColor=BackColor};
        right.Controls.Add(rule);
        Caption(right,"在 QQ 里这样用",21,266,340,30,11,Ink,true);
        Caption(right,"切换 1",21,302,90,25,10,Accent,true);
        Caption(right,"选择第一个群，再粘贴文字",115,302,250,25,9.5f,Dim);
        Caption(right,"汇总",21,332,90,25,10,Accent,true);
        Caption(right,"查看近 24 小时的重点",115,332,250,25,9.5f,Dim);
        Caption(right,"日报",21,362,90,25,10,Accent,true);
        Caption(right,"查看最近一期晚报",115,362,250,25,9.5f,Dim);

        tip = Caption(this,"仅处理你发来的文字。配置与记录在本机加密保存，记录保留 7 天。",28,536,575,57,9.5f,Dim);
        start = ActionButton(this,"保存并连接",620,542,182,45,true,delegate {
            if (worker == null) Launch(); else StopWorker();
        });
        FormClosing += delegate { closing=true; StopWorker(); };
        ResumeLayout(true);
        if (preview) return;
        try {
            if (File.Exists(FileName)) {
                var s = Unpack(File.ReadAllBytes(FileName));
                app.Text=s.appId;
                secret.Text=s.appSecret;
                groupNames.Lines=s.groups;
                key=s.key;
                if (Convert.FromBase64String(key).Length != 32) throw new InvalidDataException();
            } else {
                var bytes = new byte[32];
                using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
                key=Convert.ToBase64String(bytes);
            }
        } catch {
            start.Enabled=false;
            ShowTip("无法解密本机配置。请使用原 Windows 账号，原文件没有被覆盖。",true);
        }
    }
    static byte[] Pack(Settings s) {
        return ProtectedData.Protect(Utf8.GetBytes(Json.Serialize(s)),null,DataProtectionScope.CurrentUser);
    }
    static Settings Unpack(byte[] data) {
        return Json.Deserialize<Settings>(Utf8.GetString(ProtectedData.Unprotect(data,null,DataProtectionScope.CurrentUser)));
    }
    static string NodePath() {
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),"fnm","node-versions");
        if (Directory.Exists(root)) {
            foreach (string dir in Directory.GetDirectories(root, "v*").OrderByDescending(p => new DirectoryInfo(p).LastWriteTimeUtc)) {
                string path = Path.Combine(dir,"installation","node.exe");
                if (File.Exists(path) && FileVersionInfo.GetVersionInfo(path).FileMajorPart >= 22) return path;
            }
        }
        var candidate = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs","node.exe");
        if (File.Exists(candidate)) return candidate;
        foreach (var dir in Environment.GetEnvironmentVariable("PATH").Split(';')) {
            if (String.IsNullOrWhiteSpace(dir) || !Path.IsPathRooted(dir)) continue;
            string file = Path.Combine(dir,"node.exe");
            if (File.Exists(file)) return file;
        }
        throw new FileNotFoundException("node");
    }
    void ShowTip(string text,bool warning) {
        tip.Text=text;
        tip.ForeColor=warning ? Warn : Dim;
    }
    void SetRunning(bool active) {
        app.Enabled=secret.Enabled=groupNames.Enabled=!active;
        start.Text=active ? "停止运行" : "保存并连接";
        badge.Text=active ? "连接中" : "未连接";
        state.Text="连接后，在 QQ 私聊机器人发送下方指令。";
        pairing.Text="等待连接";
        command=null;
        copy.Enabled=false;
    }
    void Output(string line) {
        int sep=line.IndexOf('\t');
        if (sep < 0) return;
        string msg = line.Substring(sep+1);
        switch (line.Substring(0,sep)) {
            case "status":
                badge.Text=msg=="在线" ? "在线" : "重连中";
                if (msg=="在线") ShowTip("最小化后继续运行，关闭窗口即停止。只处理你私聊发来的文字。",false);
                else { ShowTip(msg,true); copy.Enabled=false; pairing.Text="等待重连"; }
                break;
            case "pin":
                state.Text="仅私聊自己的机器人发送此指令，15 分钟有效，过期自动更新。";
                pairing.Text=command=msg;
                copy.Enabled=true;
                break;
            case "bound":
                command=null;
                pairing.Text=msg;
                state.Text="绑定完成。只有绑定的账号可以提交文字和查询日报。";
                copy.Enabled=false;
                break;
            case "daily": daily.Text=msg; break;
            case "warning": case "fatal": ShowTip(msg,true); break;
        }
    }
    void Launch() {
        var names = groupNames.Lines.Select(s=>s.Trim()).Where(s=>s.Length>0).ToArray();
        if (names.Length<1 || names.Length>12 || names.Any(s=>s.Length>24 || s.Contains("【") || s.Contains("】")) ||
            names.Distinct().Count()!=names.Length) {
            ShowTip("请填写 1 至 12 个不同的群名，每行一个，不超过 24 个字符，不含【】。",true);
            return;
        }
        var cfg = new Settings {appId=app.Text.Trim(),appSecret=secret.Text.Trim(),groups=names,key=key};
        if (!Regex.IsMatch(cfg.appId,@"^[0-9]{4,24}$") || String.IsNullOrWhiteSpace(cfg.appSecret)) {
            ShowTip("请填写开放平台的机器人 AppID 和 AppSecret。不要输入个人 QQ 密码。",true);
            return;
        }
        try {
            if (File.Exists(FileName)) {
                var previous = Unpack(File.ReadAllBytes(FileName));
                if (previous.appId==cfg.appId && previous.groups.Except(names).Any() &&
                    MessageBox.Show(this,"已移除或改名的群将清除本机记录。确定要继续吗？","确认修改群名",MessageBoxButtons.OKCancel,
                    MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.OK) return;
            }
            var info = new ProcessStartInfo(NodePath(),"worker.mjs") {
                WorkingDirectory=Home, UseShellExecute=false, CreateNoWindow=true,
                RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true,
                StandardOutputEncoding=Utf8, StandardErrorEncoding=Utf8
            };
            info.EnvironmentVariables.Remove("NODE_OPTIONS");
            info.EnvironmentVariables.Remove("NODE_TLS_REJECT_UNAUTHORIZED");
            if (!File.Exists(Path.Combine(Home,"node_modules","@tencent-connect","qqbot-nodejs","dist","index.js"))) {
                ShowTip("未找到腾讯 SDK。请按使用说明恢复依赖。",true);
                return;
            }
            Directory.CreateDirectory(Folder);
            File.WriteAllBytes(FileName+".new", Pack(cfg));
            if (File.Exists(FileName)) File.Replace(FileName+".new", FileName, null);
            else File.Move(FileName+".new",FileName);
            var child = new Process {StartInfo=info, EnableRaisingEvents=true};
            bool hadError=false;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs arg) {
                if (arg.Data==null || closing) return;
                try { BeginInvoke((Action)delegate {
                    if (worker!=child) return;
                    if (arg.Data.StartsWith("fatal\t")) hadError=true;
                    Output(arg.Data);
                }); } catch (InvalidOperationException) {}
            };
            child.ErrorDataReceived += delegate { };
            child.Exited += delegate {
                if (closing) return;
                try { BeginInvoke((Action)delegate {
                    if (worker!=child) return;
                    worker=null;
                    child.Dispose();
                    SetRunning(false);
                    if (!hadError) ShowTip("服务已退出。请检查 Node.js、机器人凭证与网络，然后重新连接。",true);
                }); } catch (InvalidOperationException) {}
            };
            child.Start();
            worker=child;
            SetRunning(true);
            ShowTip("正在通过腾讯官方 SDK 连接 QQ 机器人。",false);
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            byte[] data = Utf8.GetBytes(Json.Serialize(cfg)+"\n");
            child.StandardInput.BaseStream.Write(data,0,data.Length);
            child.StandardInput.BaseStream.Flush();
            Array.Clear(data,0,data.Length);
        } catch (FileNotFoundException) {
            StopWorker();
            ShowTip("没有找到可用的 Node.js 或程序文件，请查看使用说明。",true);
        } catch {
            StopWorker();
            ShowTip("未能启动，请检查本机文件、目录写入权限和 Node.js 环境。",true);
        }
    }
    void StopWorker() {
        var child = worker;
        worker=null;
        if (child==null) return;
        try {
            if (!child.HasExited) child.StandardInput.Close();
        } catch {}
        try {
            if (!child.WaitForExit(2200)) child.Kill();
        } catch {}
        child.Dispose();
        SetRunning(false);
        ShowTip("已停止。再次连接后可继续收取私聊和推送日报。",false);
    }

    [STAThread]
    static int Main(string[] args) {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args.Length==1 && args[0]=="--check") {
            var sample=new Settings {appId="123456",appSecret="sample",groups=new[]{"示例"}};
            if (Unpack(Pack(sample)).groups[0]!="示例" || !File.Exists(NodePath())) return 1;
            using (var window = new DigestWindow(true)) {
                window.CreateControl();
                using (var bitmap = new Bitmap(window.ClientSize.Width,window.ClientSize.Height)) {
                    foreach (Control c in window.Controls) c.CreateControl();
                    using (Graphics surface = Graphics.FromImage(bitmap)) surface.Clear(window.BackColor);
                    foreach (Control c in window.Controls) {
                        c.DrawToBitmap(bitmap,c.Bounds);
                        foreach (Control inner in c.Controls) {
                            var rect=inner.Bounds;
                            rect.Offset(c.Location);
                            inner.DrawToBitmap(bitmap,rect);
                        }
                    }
                    bitmap.Save(Path.Combine(Path.GetTempPath(),"qqdigest-check.png"));
                }
            }
            return 0;
        }
        bool first;
        using (var mutex=new Mutex(true,@"Local\QQPrivateDigest_8A91E2B2",out first)) {
            if (!first) { MessageBox.Show("群消息助手已在运行，请从任务栏打开。","群消息助手"); return 0; }
            Application.Run(new DigestWindow(false));
        }
        return 0;
    }
}
