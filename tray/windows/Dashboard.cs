using System;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;
using System.Collections.Generic;

namespace AgentMux.Tray
{
    internal sealed class Dashboard : Form
    {
        private readonly TrayContext _tray;
        private readonly Panel _body = new Panel { AutoScroll = true };
        private readonly Point _anchor = Cursor.Position;
        private readonly Font _bold, _title;
        private readonly Button _refresh, _agents;
        private readonly Label _heading, _status, _version;
        private int _width, _y;
        private UsageHint _claudeHint;
        private Button _claudeAction;
        private int _claudeRows;
        private int P(int n) => (int)Math.Round(n * DeviceDpi / 96.0);
        private static readonly Color Ink = Color.FromArgb(24,35,53), Muted = Color.FromArgb(84,101,121);
        private static readonly Color Blue = Color.FromArgb(25,85,178), Green = Color.FromArgb(0,132,100);
        private static readonly Color Red = Color.FromArgb(185,44,53), Amber = Color.FromArgb(159,85,6);

        public Dashboard(TrayContext tray, bool smoke = false)
        {
            _tray = tray;
            Text = "AgentMux";
            Font = new Font("Segoe UI",9f);
            _bold = new Font(Font,FontStyle.Bold);
            _title = new Font("Segoe UI",13f,FontStyle.Bold);
            BackColor = Color.FromArgb(242,245,249);
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = !smoke;
            KeyPreview = true;
            AutoScaleMode = AutoScaleMode.None;
            _heading = Caption("AgentMux",Ink); _heading.Font = _title;
            _status = Caption("",Muted);
            _refresh = ActionButton("Refresh");
            _refresh.Click += async (s,e) => await tray.RefreshAllAsync();
            _agents = ActionButton("Agents…");
            _agents.Click += (s,e) => tray.OpenAgents(null);
            _version = Caption("v" + Application.ProductVersion.Split('+')[0],Muted);
            _version.TextAlign = ContentAlignment.MiddleRight;
            Controls.AddRange(new Control[]{_heading,_status,_refresh,_body,_agents,_version});
            if (!smoke) Deactivate += (s,e) => { if (Visible && !IsDisposed) Close(); };
            KeyDown += (s,e) => { if (e.KeyCode == Keys.Escape) Close(); };
            Load += (s,e) => Render();
            DpiChanged += (s,e) => BeginInvoke((Action)Render);
        }

        private static Label Caption(string text, Color color) => new Label {
            Text=text,ForeColor=color,AutoEllipsis=true,UseMnemonic=false,TextAlign=ContentAlignment.MiddleLeft
        };
        private Button ActionButton(string label)
        {
            var button = new Button {Text=label,FlatStyle=FlatStyle.Flat,ForeColor=Blue,BackColor=Color.White,
                Cursor=Cursors.Hand,Font=_bold,UseMnemonic=false};
            button.FlatAppearance.BorderSize=0;
            return button;
        }
        private void Add(Control c,int height)
        {
            c.SetBounds(0,_y,_width,P(height));
            _body.Controls.Add(c);
            _y += P(height+7);
        }

        private void Alert(string title, string action, Color color, Action click)
        {
            var row = new Panel {BackColor=Color.White};
            var text = Caption(title,color);
            var button = ActionButton(action);
            text.SetBounds(P(12),0,_width-P(132),P(48));
            button.SetBounds(_width-P(116),P(4),P(112),P(40));
            button.Click += (s,e) => click();
            row.Controls.AddRange(new Control[]{text,button});
            Add(row,48);
            text.Anchor=AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Top;
            button.Anchor=AnchorStyles.Right|AnchorStyles.Top;
        }

        public void Render()
        {
            if (IsDisposed) return;
            var snapshot = _tray.Snapshot;
            var area = Screen.FromPoint(_anchor).WorkingArea;
            int width = Math.Min(P(430),area.Width-P(16));
            int offset = _body.VerticalScroll.Value;
            SuspendLayout();
            _body.SuspendLayout();
            _body.AutoScrollPosition = Point.Empty;
            while (_body.Controls.Count > 0) _body.Controls[0].Dispose();
            _width = width-P(32);
            _y=0;
            var running = (int)(J.Num(snapshot,"summary","running") ?? 0);
            var queued = (int)(J.Num(snapshot,"summary","queued") ?? 0);
            _status.Text = snapshot == null ? (_tray.Problem==null?"Checking…":"Offline") :
                (running>0 ? running+" running" : "Idle") + (queued>0 ? " · "+queued+" queued" : "");
            _refresh.Enabled = _tray.CanRefresh;
            _agents.Enabled = snapshot!=null && _tray.Cli!=null;
            if (_tray.Problem!=null)
                Alert("Could not refresh AgentMux","Details",Red,()=>{ Close(); _tray.Details("AgentMux",_tray.Problem); });
            foreach(var alert in _tray.Alerts)
            {
                string level=J.Str(alert,"level");
                Alert(J.Str(alert,"title"),J.Str(alert,"action","label")??"Details",
                    level=="error"?Red:level=="update"?Blue:Amber,()=>_ = _tray.Act(alert));
            }
            if(snapshot!=null)
            {
                foreach(var kind in TrayModel.Kinds) Card(snapshot,kind);
                var jobs=J.List(snapshot,"sessions").Where(j=>J.Bool(j,"active")).Take(5).ToList();
                if(jobs.Count>0)
                {
                    var title=Caption("Active sessions",Muted);
                    title.Font=_bold;
                    Add(title,22);
                    foreach(var job in jobs)
                    {
                        var start = TrayModel.ParseUtc(J.Str(job,"startedAt"));
                        var age = start.HasValue ? "   ·   "+TrayModel.CompactSpan(DateTime.UtcNow-start.Value) : "";
                        Add(Caption(TrayModel.ShortLabel(J.Str(job,"provider"))+"   ·   "+
                            (J.Str(job,"name")??J.Str(job,"id"))+"   ·   "+
                            (J.Str(job,"activity","label")??J.Str(job,"state"))+age,Ink),21);
                    }
                }
            }
            int height = Math.Min(Math.Max(P(148),_y+P(110)),area.Height-P(16));
            ClientSize = new Size(width,height);
            _heading.SetBounds(P(18),P(8),P(120),P(40));
            _status.SetBounds(P(140),P(9),width-P(252),P(40));
            _refresh.SetBounds(width-P(104),P(12),P(88),P(32));
            _body.SetBounds(P(16),P(56),width-P(32),height-P(110));
            if(_y-P(7)>_body.Height)
                foreach(Control c in _body.Controls) c.Width -= SystemInformation.VerticalScrollBarWidth;
            _body.ResumeLayout(true);
            _body.AutoScrollPosition = new Point(0,offset);
            _agents.SetBounds(P(16),height-P(45),P(98),P(32));
            _version.SetBounds(width-P(178),height-P(45),P(160),P(32));
            if (TopMost) Location = new Point(Math.Min(area.Right-width-P(8),Math.Max(area.Left+P(8),_anchor.X-width/2)),
                _anchor.Y < area.Top+area.Height/2 ? area.Top+P(8) : area.Bottom-height-P(8));
            ResumeLayout(true);
        }

        private void Card(object snapshot,string kind)
        {
            var a = TrayModel.Agent(snapshot,kind);
            var p = TrayModel.Provider(snapshot,kind);
            bool installed=J.Bool(p,"installed"), active=installed && a!=null && J.Bool(a,"enabled");
            bool attention=J.Bool(p,"loginRequired") || _tray.Alerts.Any(x=>J.Str(x,"agent")==kind && J.Str(x,"level")!="update");
            string name=TrayModel.ShortLabel(kind);
            string info=!installed?"Not installed":a==null?"Register":!active?"Off":J.Bool(p,"loginRequired")?"Sign in":
                string.Join(" · ",new[]{J.Str(a,"defaults","modelName")??"Default",J.Str(a,"defaults","thoughtLevelName")}.Where(x=>!string.IsNullOrEmpty(x)));
            // Claude's stream can report only when a window resets; that row stays, with the reason under it.
            var windows=J.List(p,"usage","windows").Where(w=>J.Num(w,"usedPercent").HasValue ||
                (kind=="claude" && TrayModel.FormatReset(J.Str(w,"resetsAt"))!=null)).ToList();
            var hint=kind=="claude" && active?TrayModel.ClaudeUsage(p):null;
            bool stale=J.Str(p,"usage","freshness")=="stale" || _tray.LastError!=null;
            var button=ActionButton("");
            button.AccessibleName=name+" "+info+(hint==null?"":". "+hint.Text);
            button.Click+=(s,e)=>_tray.OpenAgents(kind);
            button.Paint+=(s,e)=>{
                var g=e.Graphics;
                void TextAt(string t,int left,int top,int w,Color color, bool bold=false,bool right=false) =>
                    TextRenderer.DrawText(g,t,bold?_bold:Font,new Rectangle(P(left),P(top),w,P(22)),color,
                        TextFormatFlags.EndEllipsis|TextFormatFlags.SingleLine|TextFormatFlags.VerticalCenter|TextFormatFlags.NoPrefix|
                        (right?TextFormatFlags.Right:TextFormatFlags.Left));
                using(var dot=new SolidBrush(!active?Muted:attention?Amber:Green))
                    g.FillEllipse(dot,P(14),P(16),P(9),P(9));
                TextAt(name,31,9,P(105),active?Ink:Muted,true);
                TextAt(info,138,9,button.Width-P(154),Muted,false,true);
                if(!active) return;
                int y=36;
                foreach(var w in windows)
                {
                    double? used=J.Num(w,"usedPercent");
                    double left=used.HasValue?Math.Max(0,Math.Min(100,100-used.Value)):0;
                    var color=stale||!used.HasValue?Muted:left<=0?Red:left<=10?Amber:Green;
                    string reset=TrayModel.FormatReset(J.Str(w,"resetsAt"));
                    var pool = J.Str(w,"poolLabel");
                    var period = J.Str(w,"label") ?? "Usage";
                    int barStart = pool == null ? 74 : 148;
                    if(pool!=null) TextAt(pool,14,y,P(83),Muted);
                    TextAt(period,pool==null?14:98,y,P(pool==null?58:48),Muted);
                    int length=Math.Max(1,button.Width-P(barStart+198));
                    using(var track=new SolidBrush(Color.FromArgb(228,234,241)))g.FillRectangle(track,P(barStart),P(y+9),length,P(5));
                    using(var bar=new SolidBrush(color))g.FillRectangle(bar,P(barStart),P(y+9),(int)Math.Round(length*left/100),P(5));
                    int edge=button.Width-P(204);
                    TextAt(used.HasValue?left.ToString("0")+"% left":"—",edge*96/DeviceDpi,y,P(80),color,true,true);
                    TextAt(reset==null?"":"resets "+reset,(button.Width-P(120))*96/DeviceDpi,y,P(105),Muted,false,true);
                    y+=24;
                }
                if(hint!=null) TextAt(hint.Text,14,y,button.Width-P(hint.Action==null?28:124),Muted);
                else if(windows.Count==0 || stale)
                    TextAt(windows.Count==0?"Usage unavailable":"Updated "+J.Ago(J.Str(p,"usage","observedAt")),14,y,button.Width-P(28),Muted);
            };
            Add(button,!active?42:46+windows.Count*24+(hint!=null||windows.Count==0||stale?24:0));
            if(kind!="claude") return;
            _claudeHint=hint;
            _claudeRows=active?windows.Count:0;
            _claudeAction=null;
            if(hint?.Action==null) return;
            bool connect=hint.Action==UsageHint.Connect;
            var act=_claudeAction=ActionButton(connect && _tray.Connecting?"Connecting…":hint.Action);
            act.AccessibleName=connect?"Connect Claude usage":"Claude usage details";
            act.Enabled=!connect || _tray.CanConnect;
            act.SetBounds(_width-P(106),P(35+windows.Count*24),P(96),P(26));
            act.Anchor=AnchorStyles.Top|AnchorStyles.Right;
            act.Click+=(s,e)=>{
                if(connect) _tray.ConnectClaudeUsage();
                else { Close(); _tray.Details("Claude usage",hint.Detail); }
            };
            button.Controls.Add(act);
        }

        /// <summary>Reports the Claude usage line. Clicks Connect only when asked to.</summary>
        public void CheckClaudeUsage(System.Text.StringBuilder report, bool click = false)
        {
            report.AppendLine("claude usage rows="+_claudeRows+" action="+(_claudeAction?.Text??"none")+
                " text="+(_claudeHint?.Text??"none"));
            if(_claudeHint?.Detail!=null) report.AppendLine("claude usage detail="+_claudeHint.Detail.Replace("\n"," "));
            if(click) _claudeAction.PerformClick();
        }
        protected override void Dispose(bool disposing)
        {
            if(disposing){ _title.Dispose(); _bold.Dispose(); }
            base.Dispose(disposing);
        }
    }
}
